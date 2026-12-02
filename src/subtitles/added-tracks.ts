import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, extname, join } from "path";
import { Logger } from "../core/logger";
import { run } from "../core/process";
import type { JobSettings } from "../core/types";
import { FONT_EXTS, fontRegistry, listMkvAttachments, scanFontNames, type ResolvedFace } from "../fonts/fonts";
import { originalPath } from "../fonts/font-cut";
import { readFontCoverage } from "../fonts/glyph-coverage";
import { createFaceMaterializer, isRabbitGroupFace, type FaceMaterializer } from "../fonts/inject";
import { assTrackIds, dropAttachmentArgs, fileFontState, needsFontPass, readAssTracks, refreshFonts, type FileFontState } from "../fonts/rabbit-faces";
import { normalizeFontName } from "./ass-classifier";
import { restyleAssDialogueFont } from "./ass-style";
import { applyFontFallbacks, chooseFontFallbacks, closestFaceCoverage, findGlyphGaps, type FallbackFace, type FallbackFamily } from "./glyph-fallback";
import { zlibWorthIt } from "./zlib-probe";

/** A subtitle track Rabbit adds to a file, translated or downloaded. */
export interface AddedTrack {
	file: string;
	format: "ass" | "srt";
	/** MKV language tag, which picks the face for its script. */
	language: string;
	/** Its dialogue uses the font group. */
	restyle?: boolean;
}

/** A font the output keeps, with the characters it draws there. */
export type KeptFont = FallbackFace & { family: string };

/**
 * What each font draws. `full` is the copy whose characters count when the
 * output gets it instead, such as the original of a font Rabbit cut down.
 */
export async function readKeptFonts(
	fonts: readonly { path: string; family: string; names: string[]; full?: string | null }[],
	signal?: AbortSignal,
): Promise<KeptFont[]> {
	const out: KeptFont[] = [];
	for (const font of fonts) {
		const now = await readFontCoverage(font.path, signal);
		if (!now) continue;
		const full = font.full && font.full !== font.path ? await readFontCoverage(font.full, signal) : null;
		out.push({ family: font.family, names: font.names, bold: now.bold, italic: now.italic, codepoints: (full ?? now).codepoints });
	}
	return out;
}

/** The fonts of a file a remux keeps, with the characters the font pass gives back to the ones Rabbit made or cut down. */
export function keptFontsOfState(state: FileFontState, signal?: AbortSignal): Promise<KeptFont[]> {
	return readKeptFonts(
		state.fonts.map((font) => ({
			path: font.path,
			family: font.family,
			names: font.names,
			full: font.recipe ? fontRegistry.findFaceFile(font.recipe.group, font.recipe.face)?.path : font.original ? originalPath(font.original) : null,
		})),
		signal,
	);
}

function familiesOf(fonts: readonly KeptFont[]): FallbackFamily[] {
	const families = new Map<string, FallbackFamily>();
	for (const font of fonts) {
		const key = normalizeFontName(font.family);
		const entry = families.get(key) ?? { family: font.family, faces: [] };
		entry.faces.push(font);
		families.set(key, entry);
	}
	return [...families.values()];
}

const listChars = (cps: Iterable<number>) => [...cps].map((cp) => String.fromCodePoint(cp)).join(" ");

export interface FinishedTracks {
	/** Faces of the font group to attach. */
	faces: ResolvedFace[];
	/** Names of kept fonts the tracks now draw text in that they did not, so the font stays. */
	keptNames: Set<string>;
}

/**
 * Gives every added track that uses the font group its final face: the
 * group's face for the track's language, with the group's look, under the
 * family name the materializer found free. Text a track draws in a font that
 * lacks its letters, such as a sign translated from Russian into Slovenian in
 * a Cyrillic font, is then drawn in a font that has them: the kept font or
 * group face the track reads in most, else another that fits. Rewrites `file`
 * in place.
 */
export async function finishAddedTracks(
	tracks: AddedTrack[],
	settings: JobSettings,
	tempDir: string,
	materialize: FaceMaterializer,
	kept: readonly KeptFont[] = [],
	signal?: AbortSignal,
): Promise<FinishedTracks> {
	const faces = new Map<string, ResolvedFace>();
	const keptNames = new Set<string>();
	const made = new Map<string, KeptFont>();
	const madeFace = async (face: ResolvedFace) => {
		if (!made.has(face.path)) {
			const coverage = await readFontCoverage(face.path, signal);
			if (coverage)
				made.set(face.path, { family: face.family, names: face.names, bold: coverage.bold, italic: coverage.italic, codepoints: coverage.codepoints });
		}
		return made.get(face.path);
	};
	const keptFamilies = familiesOf(kept);

	for (const [i, track] of tracks.entries()) {
		if (track.format !== "ass" || !existsSync(track.file)) continue;
		const raw = readFileSync(track.file, "utf-8");
		let text = raw;
		if (track.restyle) {
			const { face: baseFace, appearance } = fontRegistry.resolveFaceAndStyle(settings.fontGroup, track.language, raw);
			const face = await materialize(baseFace, appearance);
			text = restyleAssDialogueFont(raw, { ...appearance, fontName: face?.family || settings.fontGroup }, true);
			// Styled earlier with the same family, the text may not change here, but the face is still needed.
			if (face) {
				faces.set(face.path, face);
				await madeFace(face);
			} else Logger.warn(`[fonts] No face in group "${settings.fontGroup}" for the added ${track.language} subtitle`);
		}

		const known = () => [...kept, ...made.values()];
		const coverageOf = (font: string, bold: boolean, italic: boolean) => closestFaceCoverage(known(), font, bold, italic);
		const gaps = findGlyphGaps(text, coverageOf);
		if (gaps.length) {
			const group = new Map<string, ResolvedFace>();
			for (const script of new Set(gaps.map((gap) => gap.script))) {
				const chars = gaps.filter((gap) => gap.script === script).flatMap((gap) => [...gap.missing]);
				const probe = `Dialogue: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,,${String.fromCodePoint(...chars)}`;
				const { face: baseFace, appearance } = fontRegistry.resolveFaceAndStyle(settings.fontGroup, track.language, probe);
				const face = await materialize(baseFace, appearance);
				if (face && (await madeFace(face))) group.set(normalizeFontName(face.family), face);
			}
			const groupFamilies = familiesOf([...made.values()].filter((face) => group.has(normalizeFontName(face.family))));
			const families = [...groupFamilies, ...keptFamilies.filter((f) => !group.has(normalizeFontName(f.family)))];
			const { chosen, unfixed } = chooseFontFallbacks(text, coverageOf, families);
			text = applyFontFallbacks(
				text,
				chosen.map((c) => c.rule),
			);
			const drawn = new Map<string, Set<number>>();
			for (const { gap, family } of chosen) {
				const face = group.get(normalizeFontName(family.family));
				if (face) faces.set(face.path, face);
				else for (const f of family.faces) for (const name of f.names) keptNames.add(name);
				const key = `${gap.name}\n${family.family}`;
				drawn.set(key, new Set([...(drawn.get(key) ?? []), ...gap.missing]));
			}
			for (const [key, cps] of drawn) {
				const [from, to] = key.split("\n");
				Logger.info(`[fonts] The added ${track.language} subtitle draws ${listChars(cps)} in "${to}", as "${from}" lacks them`);
			}
			for (const gap of unfixed) Logger.warn(`[fonts] No font draws ${listChars(gap.missing)} for "${gap.name}" in the added ${track.language} subtitle`);
		}

		if (text !== raw) {
			const file = join(tempDir, `added_${i}.final.ass`);
			writeFileSync(file, text, "utf-8");
			track.file = file;
		}
	}
	return { faces: [...faces.values()], keptNames };
}

export interface FontReservations {
	/** Font names taken by attachments the remux keeps. */
	occupied: Set<string>;
	/** Attachment file names already in the file, lower case. */
	attachedFiles: Set<string>;
}

/**
 * Font names a remux must not reuse, as the file keeps all its attachments.
 * A face Rabbit attached in an earlier pass is recognised by its file name,
 * such as noto_sans.ttf for "Noto Sans", and left free so it is reused rather
 * than attached again under a new name.
 */
export async function remuxFontReservations(mkvPath: string, settings: JobSettings, tempDir: string, signal?: AbortSignal): Promise<FontReservations> {
	const occupied = new Set<string>();
	const attachedFiles = new Set<string>();
	const fonts = (await listMkvAttachments(mkvPath, signal)).filter((a) => FONT_EXTS.has(extname(a.fileName).toLowerCase()));
	for (const a of fonts) attachedFiles.add(a.fileName.toLowerCase());
	if (!fonts.length) return { occupied, attachedFiles };

	const outById = new Map(fonts.map((a) => [a.id, join(tempDir, `remux_font_${a.id}${extname(a.fileName).toLowerCase()}`)]));
	const extracted = await run(["mkvextract", mkvPath, "attachments", ...fonts.map((a) => `${a.id}:${outById.get(a.id)}`)], { signal });
	if (extracted.code !== 0) Logger.warn(`[fonts] Could not read the fonts attached to ${basename(mkvPath)}. Reserving their file names only.`);

	for (const a of fonts) {
		const out = outById.get(a.id)!;
		const { family, names } = existsSync(out) ? await scanFontNames(out, signal) : { family: "", names: [] };
		const ext = extname(a.fileName).toLowerCase();
		const ours = isRabbitGroupFace(a.fileName, family, settings.fontGroup);
		if (ours) continue;
		if (names.length) for (const name of names) occupied.add(name);
		else occupied.add(normalizeFontName(basename(a.fileName, extname(a.fileName))));
	}
	return { occupied, attachedFiles };
}

/** The same reservations, from fonts the caller already read. */
function stateReservations(state: FileFontState, settings: JobSettings): FontReservations {
	const occupied = new Set<string>();
	const attachedFiles = new Set(state.fonts.map((font) => font.fileName.toLowerCase()));
	for (const font of state.fonts) {
		if (isRabbitGroupFace(font.fileName, font.family, settings.fontGroup)) continue;
		if (font.names.length) for (const name of font.names) occupied.add(name);
		else occupied.add(normalizeFontName(basename(font.fileName, extname(font.fileName))));
	}
	return { occupied, attachedFiles };
}

/** mkvmerge arguments attaching the faces the file does not have yet. */
export function addedFontArgs(faces: ResolvedFace[], attachedFiles: Set<string>): string[] {
	const args: string[] = [];
	for (const face of faces) {
		if (attachedFiles.has(face.fileName.toLowerCase())) continue;
		attachedFiles.add(face.fileName.toLowerCase());
		args.push("--attachment-mime-type", face.mime || "font/ttf", "--attachment-name", face.fileName, "--attach-file", face.path);
	}
	return args;
}

export interface RemuxAddition {
	/** Attachment arguments for the fonts the added tracks need. */
	fontArgs: string[];
	/** Arguments placed before the file's own input, leaving out the faces rebuilt in `fontArgs`. */
	inputArgs: string[];
	/** Per-track mkvmerge compression arguments, empty when compression is off. */
	compressionArgs: Map<string, string[]>;
}

/**
 * Prepares tracks appended to an existing file without re-encoding: their
 * final font, the attachments that font needs, and compression when it pays.
 */
export async function prepareRemuxAddition(
	mkvPath: string,
	tracks: AddedTrack[],
	settings: JobSettings,
	tempDir: string,
	signal?: AbortSignal,
): Promise<RemuxAddition> {
	let fontArgs: string[] = [];
	let inputArgs: string[] = [];
	const withAss = tracks.some((t) => t.format === "ass" && existsSync(t.file));
	const state = await fileFontState(mkvPath, settings, tempDir, signal);
	if (withAss || needsFontPass(state)) {
		const reservations = state.readable ? stateReservations(state, settings) : await remuxFontReservations(mkvPath, settings, tempDir, signal);
		const materialize = createFaceMaterializer({ tempDir, occupiedNames: reservations.occupied, signal });
		const keptFonts = withAss ? await keptFontsOfState(state, signal) : [];
		const faces = withAss ? (await finishAddedTracks(tracks, settings, tempDir, materialize, keptFonts, signal)).faces : [];
		// The faces cover the text the file keeps and the text it gains, so both are read.
		if (faces.length || needsFontPass(state)) {
			const ids = await assTrackIds(mkvPath, signal);
			const kept = ids && (await readAssTracks(mkvPath, ids, tempDir, signal));
			if (kept) {
				const added = tracks.filter((t) => t.format === "ass" && existsSync(t.file)).map((t) => readFileSync(t.file, "utf-8"));
				const refreshed = await refreshFonts({
					mkvPath,
					texts: [...kept, ...added],
					added: faces.map((base) => ({ family: base.family, base })),
					state,
					settings,
					tempDir,
					signal,
				});
				fontArgs = refreshed.attachArgs;
				inputArgs = dropAttachmentArgs(refreshed.dropAttachmentIds);
			} else {
				// Without the file's own text the faces it has stay, and only missing ones are added.
				fontArgs = addedFontArgs(faces, reservations.attachedFiles);
			}
		}
	}
	if (fontArgs.length) Logger.info(`[fonts] Attaching ${fontArgs.filter((_, i) => fontArgs[i - 1] === "--attachment-name").join(", ")}`);
	const compressionArgs = new Map<string, string[]>();
	if (settings.compressSubtitles) {
		const minSavings = settings.compressSubtitlesMinSavings ?? 10;
		for (const track of tracks) {
			const worth = existsSync(track.file) && (await zlibWorthIt(track.file, tempDir, minSavings, signal));
			compressionArgs.set(track.file, ["--compression", worth ? "0:zlib" : "0:none"]);
		}
	}
	return { fontArgs, inputArgs, compressionArgs };
}
