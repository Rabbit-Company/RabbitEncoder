import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { basename, extname, join } from "path";
import { createHash, randomUUID } from "crypto";
import { mapPool } from "../core/concurrency";
import { CancelledError, run } from "../core/process";
import type {
	FontCheckFallback,
	FontCheckFile,
	FontCheckFileGap,
	FontCheckFileFont,
	FontCheckFileUnused,
	FontCheckFont,
	FontCheckChoice,
	FontCheckFontLanguage,
	FontCheckProblem,
	FontCheckGap,
	FontCheckJobRequest,
	FontCheckMissing,
	FontCheckResult,
	FontCheckUnused,
	RepairPlan,
	SubtitleAddFont,
	SubtitleFileFontSource,
} from "../core/types";
import { originalPath, readOriginalMarker } from "../fonts/font-cut";
import { readFontMarks } from "../fonts/font-instance";
import { FONT_EXTS, fontRegistry } from "../fonts/fonts";
import { isRabbitGroupFace } from "../fonts/inject";
import { legacyRecipe } from "../fonts/rabbit-faces";
import { readFontCoverage } from "../fonts/glyph-coverage";
import { faceCandidateKeys, type ScriptName } from "../fonts/script-detect";
import { extractUsedFonts, normalizeFontName } from "../subtitles/ass-classifier";
import { faceUsage } from "../subtitles/face-usage";
import { assDialogueLines, drawnText } from "../subtitles/ass-runs";
import { applyFontFallbacks, findGlyphGaps, isInvisible, scriptLabel, undrawnByLine, type GlyphGap } from "../subtitles/glyph-fallback";
import { auditTrack, identifyMatroska, sanitizeRepairPlan } from "./repair";
import { readInputFonts, type InputFont } from "./repair-fonts";
import { assFontSpellings, isWindowsFont } from "./subtitle-files";

const isAssCodec = (codecId: string | undefined) => codecId === "S_TEXT/ASS" || codecId === "S_TEXT/SSA";

/** How a gap reads across the folder: the font as written, its script and some of its lines. */
export interface GapDetail {
	font: string;
	script: string;
	samples: string[];
}

/** How a family reads across the folder: text drawn in it, and a copy to preview it with. */
export interface FontDetail {
	samples: string[];
	preview?: string;
}

export interface CheckedFile {
	file: FontCheckFile;
	spellings: Map<string, string>;
	details: Map<string, GapDetail>;
	fontDetails?: Map<string, FontDetail>;
}

/** Copies of fonts a scan keeps to preview them with, by id, so a page can draw text in them. */
export interface FontPreviews {
	dir: string;
	files: Map<string, string>;
}

/** Keeps a copy of a font to preview, once for every copy with the same bytes. */
function keepPreview(previews: FontPreviews, path: string, hash: string): string {
	const id = hash.slice(0, 32);
	if (!previews.files.has(id)) {
		const out = join(previews.dir, `${id}${extname(path).toLowerCase() || ".ttf"}`);
		try {
			copyFileSync(path, out);
			previews.files.set(id, out);
		} catch {
			return "";
		}
	}
	return id;
}

/** A face of the font library to preview a family with, served from where it is. */
function libraryPreview(previews: FontPreviews, family: string): string | undefined {
	const faces = fontRegistry
		.list()
		.flatMap((group) => group.faces)
		.filter((face) => normalizeFontName(face.family) === normalizeFontName(family));
	const face = faces.find((f) => !f.italic) ?? faces[0];
	if (!face) return undefined;
	const id = `lib${createHash("sha256").update(face.path).digest("hex").slice(0, 29)}`;
	previews.files.set(id, face.path);
	return id;
}

const codepoints = (text: string) => new Set([...text].map((ch) => ch.codePointAt(0)!));
const chars = (cps: Iterable<number>) => String.fromCodePoint(...[...cps].sort((a, b) => a - b));

export interface CarriedFace {
	family: string;
	names: string[];
	bold: boolean;
	italic: boolean;
	/** What it draws now. */
	codepoints: Set<number>;
	/** What it draws once Rabbit makes it again for the text: its source, for a face Rabbit made or cut down. */
	full: Set<number>;
	/** Rabbit made it from the font group. */
	rabbit?: boolean;
	/** The attached copy. */
	path?: string;
}

/**
 * The characters of every font a video carries, now and once Rabbit makes it
 * again. A face Rabbit made before it stored recipes is known by its file name
 * and the font group.
 */
async function readCarriedFaces(fonts: InputFont[], fontGroup: string | undefined, signal?: AbortSignal): Promise<CarriedFace[]> {
	const marks = await readFontMarks(
		fonts.map((f) => f.path),
		signal,
	);
	const faces: CarriedFace[] = [];
	for (const font of fonts) {
		const now = await readFontCoverage(font.path, signal, font.hash);
		if (!now) continue;
		const mark = marks.get(font.path);
		const recipe = mark?.recipe ?? (fontGroup && isRabbitGroupFace(font.fileName, font.family, fontGroup) ? legacyRecipe(fontGroup, font.family) : null);
		const source = recipe
			? fontRegistry.findFaceFile(recipe.group, recipe.face)?.path
			: mark?.original
				? (originalPath(readOriginalMarker(mark.original) ?? "") ?? undefined)
				: undefined;
		const full = source ? await readFontCoverage(source, signal) : null;
		faces.push({
			family: font.family,
			names: font.names,
			bold: now.bold,
			italic: now.italic,
			codepoints: now.codepoints,
			full: full?.codepoints ?? now.codepoints,
			...(recipe ? { rabbit: true } : {}),
			path: font.path,
		});
	}
	return faces;
}

/**
 * The characters of the face libass would pick for a name, bold and italic:
 * the face of that name closest in style. With `after`, as it draws once a fix
 * has made Rabbit's faces again and given cut fonts their characters back.
 */
function faceCoverage(faces: readonly CarriedFace[], font: string, bold: boolean, italic: boolean, after = false): Set<number> | undefined {
	let best: CarriedFace | undefined;
	let bestScore = Infinity;
	for (const face of faces) {
		if (!face.names.includes(font)) continue;
		const score = Number(face.bold !== bold) + Number(face.italic !== italic);
		if (score < bestScore) [best, bestScore] = [face, score];
	}
	return after ? best?.full : best?.codepoints;
}

/** A family a gap's text can be drawn in instead: one the video carries, or one of the font library. */
export interface CandidateFamily {
	family: string;
	faces: CarriedFace[];
	/** For a library family, its size and the keys of its faces, such as "th". */
	library?: { size: number; keys: string[] };
}

/** Every family of the font library with the characters of each face. */
export async function readLibraryFamilies(signal?: AbortSignal): Promise<CandidateFamily[]> {
	const families = new Map<string, CandidateFamily & { library: { size: number; keys: string[] } }>();
	for (const group of fontRegistry.list()) {
		for (const face of group.faces) {
			const coverage = await readFontCoverage(face.path, signal);
			if (!coverage) continue;
			const key = normalizeFontName(face.family);
			let entry = families.get(key);
			if (!entry) families.set(key, (entry = { family: face.family, faces: [], library: { size: 0, keys: [] } }));
			entry.faces.push({
				family: face.family,
				names: face.names,
				bold: coverage.bold,
				italic: face.italic || coverage.italic,
				codepoints: coverage.codepoints,
				full: coverage.codepoints,
			});
			entry.library.keys.push(...face.keys);
			try {
				entry.library.size += Bun.file(face.path).size;
			} catch {
				/* a face that cannot be read adds nothing */
			}
		}
	}
	return [...families.values()];
}

/**
 * What still cannot be drawn once a gap's text is drawn in `candidate`: the
 * gap's characters it leaves undrawn, and characters the rewrite leaves
 * undrawn that were drawn before. Every track with the gap is rewritten as the
 * fix would and read again with the fonts the video has after it.
 */
function leftAfter(
	gap: { font: string; tracks: number[]; missing: Set<number>; keep: Set<number> },
	candidate: CandidateFamily,
	texts: ReadonlyMap<number, string>,
	faces: readonly CarriedFace[],
): Set<number> {
	const before = (font: string, bold: boolean, italic: boolean) => faceCoverage(faces, font, bold, italic, true);
	const after = (font: string, bold: boolean, italic: boolean) =>
		(candidate.library && faceCoverage(candidate.faces, font, bold, italic, true)) || before(font, bold, italic);
	const rule = { from: gap.font, to: candidate.family, chars: gap.missing, keep: gap.keep };
	const left = new Set<number>();
	for (const id of gap.tracks) {
		const text = texts.get(id);
		if (text === undefined) continue;
		const was = undrawnByLine(text, before);
		for (const [line, cps] of undrawnByLine(applyFontFallbacks(text, [rule]), after))
			for (const cp of cps) if (gap.missing.has(cp) || !was.get(line)?.has(cp)) left.add(cp);
	}
	return left;
}

/**
 * Each gap of one video as the folder sees it, with the families that can
 * draw its text instead: the ones the video carries, and library families it
 * does not carry. Each is tried on the video's own lines, and what it would
 * still leave undrawn is kept with it. A face Rabbit made or cut down is
 * judged by its source, as a fix makes it again for the new text. So a font
 * that lacks characters only because Rabbit cut them out can get them back.
 */
export function fileGaps(
	gapsByTrack: Map<number, GlyphGap[]>,
	faces: CarriedFace[],
	texts: ReadonlyMap<number, string> = new Map(),
	library: readonly CandidateFamily[] = [],
): { gaps: FontCheckFileGap[]; details: Map<string, GapDetail> } {
	const merged = new Map<string, FontCheckFileGap & { needed: Set<number>; missingSet: Set<number> }>();
	const details = new Map<string, GapDetail>();
	for (const [trackId, gaps] of gapsByTrack) {
		for (const gap of gaps) {
			const key = `${gap.font}\n${gap.script}`;
			let entry = merged.get(key);
			if (!entry)
				merged.set(key, (entry = { key, tracks: [], lines: 0, trackLines: [], missing: "", has: "", fits: [], needed: new Set(), missingSet: new Set() }));
			entry.tracks.push(trackId);
			entry.trackLines!.push(gap.lines.size);
			entry.lines += gap.lines.size;
			for (const cp of gap.missing) entry.missingSet.add(cp);
			for (const cp of gap.needed) entry.needed.add(cp);
			const detail = details.get(key) ?? { font: gap.name, script: gap.script, samples: [] };
			for (const sample of gap.samples) if (detail.samples.length < 3 && !detail.samples.includes(sample)) detail.samples.push(sample);
			details.set(key, detail);
		}
	}
	const carried = new Map<string, CandidateFamily>();
	for (const face of faces) {
		const key = normalizeFontName(face.family);
		const entry = carried.get(key) ?? { family: face.family, faces: [] };
		entry.faces.push(face);
		carried.set(key, entry);
	}
	const candidates = [...carried.values(), ...library.filter((family) => !carried.has(normalizeFontName(family.family)))];
	const gaps: FontCheckFileGap[] = [];
	for (const { needed, missingSet, ...gap } of merged.values()) {
		const font = gap.key.split("\n")[0]!;
		const named = faces.filter((face) => face.names.includes(font));
		const own = new Set(named.flatMap((face) => [...face.full]));
		const has = [...needed].filter((cp) => own.has(cp) && !missingSet.has(cp));
		gap.missing = chars(missingSet);
		gap.has = chars(has);
		// Each face of the name has to get them back, as the one libass picks depends on bold and italic.
		if (named.length && named.every((face) => [...missingSet].every((cp) => face.full.has(cp)))) gap.restorable = true;
		// A library face made for another script has these letters too, but it is no font to read them in.
		const keys = scriptKeys(missingSet);
		for (const candidate of candidates) {
			if (candidate.faces.some((face) => face.names.includes(font))) continue;
			if (candidate.library && !candidate.library.keys.some((key) => keys.has(key.toLowerCase()))) continue;
			const full = new Set(candidate.faces.flatMap((face) => [...face.full]));
			if (![...missingSet].every((cp) => full.has(cp))) continue;
			const keep = new Set(has.filter((cp) => !full.has(cp)));
			const left = leftAfter({ font, tracks: gap.tracks, missing: missingSet, keep }, candidate, texts, faces);
			gap.fits.push({
				family: candidate.family,
				keep: chars(keep),
				...(left.size ? { left: chars(left) } : {}),
				...(candidate.library ? { library: true as const } : {}),
			});
		}
		gaps.push(gap);
	}
	return { gaps, details };
}

/**
 * The font families a video carries that no line of `texts` draws text in,
 * every face of the family together. A family with one face in use keeps all
 * of them, as bold and italic overrides decide which face libass picks.
 */
export function unusedFamilies(
	fonts: readonly Pick<InputFont, "id" | "fileName" | "family" | "names" | "path">[],
	texts: readonly string[],
): FontCheckFileUnused[] {
	const usage = faceUsage(texts);
	const families = new Map<string, FontCheckFileUnused & { used: boolean }>();
	for (const font of fonts) {
		const key = normalizeFontName(font.family);
		let entry = families.get(key);
		if (!entry) families.set(key, (entry = { key, family: font.family, attachments: [], size: 0, used: false }));
		entry.attachments.push({ id: font.id, fileName: font.fileName });
		try {
			entry.size += statSync(font.path).size;
		} catch {
			/* an unreadable copy adds nothing */
		}
		if (font.names.some((name) => usage.has(name))) entry.used = true;
	}
	return [...families.values()].filter((f) => !f.used).map(({ used, ...family }) => family);
}

interface TrackUsage {
	lines: number;
	chars: Set<number>;
	samples: string[];
}

interface NameUsage {
	/** Lines drawn in it, with their characters and some of their text, by track. */
	tracks: Map<number, TrackUsage>;
	chars: Set<number>;
	samples: string[];
}

const MAX_FONT_SAMPLES = 3;

/** For every font name the subtitles draw text in, the lines of each track, the characters and some of the text. */
export function usageByName(texts: ReadonlyMap<number, string>): Map<string, NameUsage> {
	const usage = new Map<string, NameUsage>();
	for (const [id, text] of texts) {
		for (const line of assDialogueLines(text)) {
			const drawn = new Map<string, string>();
			for (const piece of line.pieces) {
				if (piece.kind !== "text" || piece.drawing) continue;
				const name = normalizeFontName(piece.font);
				const raw = drawnText(piece.raw);
				if (!name || ![...raw].some((ch) => !isInvisible(ch.codePointAt(0)!))) continue;
				drawn.set(name, (drawn.get(name) ?? "") + raw);
			}
			for (const [name, raw] of drawn) {
				let entry = usage.get(name);
				if (!entry) usage.set(name, (entry = { tracks: new Map(), chars: new Set(), samples: [] }));
				let track = entry.tracks.get(id);
				if (!track) entry.tracks.set(id, (track = { lines: 0, chars: new Set(), samples: [] }));
				track.lines++;
				for (const ch of raw) {
					const cp = ch.codePointAt(0)!;
					if (isInvisible(cp)) continue;
					entry.chars.add(cp);
					track.chars.add(cp);
				}
				const sample = raw.replace(/\s+/g, " ").trim().slice(0, 80);
				for (const samples of [entry.samples, track.samples]) if (samples.length < MAX_FONT_SAMPLES && !samples.includes(sample)) samples.push(sample);
			}
		}
	}
	return usage;
}

/** The keys of the library faces made for the scripts text is written in, as the font group picks them. */
function scriptKeys(cps: Iterable<number>): Set<string> {
	const scripts = new Set<ScriptName>();
	for (const cp of cps) {
		const label = scriptLabel(cp);
		if (label === "CJK") for (const script of ["japanese", "chinese"] as const) scripts.add(script);
		else if (SCRIPT_NAMES[label]) scripts.add(SCRIPT_NAMES[label]!);
	}
	if (!scripts.size) scripts.add("latin");
	return new Set([...scripts].flatMap((script) => faceCandidateKeys(undefined, script)));
}

/**
 * Every family a video carries, with the tracks that draw text in it and, for
 * each track, the families that draw all of its text there too: other ones the
 * video carries, and library ones it does not. So a font two languages share
 * can be replaced in one of them. Samples of the text and a face to preview go
 * to `details`.
 */
export function fileFonts(
	fonts: readonly Pick<InputFont, "id" | "fileName" | "family" | "names" | "path" | "hash">[],
	faces: readonly CarriedFace[],
	usage: ReadonlyMap<string, NameUsage>,
	spellings: ReadonlyMap<string, string>,
	library: readonly CandidateFamily[] = [],
	details?: Map<string, FontDetail>,
	previews?: FontPreviews,
): FontCheckFileFont[] {
	const families = new Map<string, FontCheckFileFont & { nameSet: Set<string>; members: typeof fonts }>();
	for (const font of fonts) {
		const key = normalizeFontName(font.family);
		let entry = families.get(key);
		if (!entry)
			families.set(key, (entry = { key, family: font.family, attachments: [], size: 0, names: [], tracks: [], chars: "", nameSet: new Set(), members: [] }));
		entry.attachments.push({ id: font.id, fileName: font.fileName });
		entry.members = [...entry.members, font];
		for (const name of font.names) entry.nameSet.add(name);
		try {
			entry.size += statSync(font.path).size;
		} catch {
			/* an unreadable copy adds nothing */
		}
	}
	const coverage = new Map<string, Set<number>>();
	for (const face of faces) {
		const key = normalizeFontName(face.family);
		const set = coverage.get(key) ?? new Set<number>();
		for (const cp of face.full) set.add(cp);
		coverage.set(key, set);
	}
	const fromLibrary = library.filter((family) => !families.has(normalizeFontName(family.family)));
	const out: FontCheckFileFont[] = [];
	for (const { nameSet, members, ...entry } of families.values()) {
		if (faces.some((face) => face.rabbit && normalizeFontName(face.family) === entry.key)) entry.rabbit = true;
		const tracks = new Map<number, TrackUsage>();
		const drawn = new Set<number>();
		const samples: string[] = [];
		const addSamples = (to: string[], from: string[]) => {
			for (const sample of from) if (to.length < MAX_FONT_SAMPLES && !to.includes(sample)) to.push(sample);
		};
		for (const name of nameSet) {
			const used = usage.get(name);
			if (!used) continue;
			entry.names.push(spellings.get(name) ?? name);
			for (const [id, track] of used.tracks) {
				const merged = tracks.get(id) ?? { lines: 0, chars: new Set<number>(), samples: [] };
				merged.lines += track.lines;
				for (const cp of track.chars) merged.chars.add(cp);
				addSamples(merged.samples, track.samples);
				tracks.set(id, merged);
			}
			for (const cp of used.chars) drawn.add(cp);
			addSamples(samples, used.samples);
		}
		const fitsOf = (text: Set<number>): FontCheckFileFont["tracks"][number]["fits"] => {
			const fits: FontCheckFileFont["tracks"][number]["fits"] = [];
			const covers = (set: Set<number> | undefined) => !!set && [...text].every((cp) => set.has(cp));
			for (const [key, set] of coverage) {
				const family = families.get(key);
				if (key !== entry.key && family && covers(set)) fits.push({ family: family.family });
			}
			// A library face made for another script draws Latin too, but it is no font to read Latin in.
			const keys = scriptKeys(text);
			for (const family of fromLibrary) {
				if (!(family.library?.keys ?? []).some((key) => keys.has(key.toLowerCase()))) continue;
				if (covers(new Set(family.faces.flatMap((face) => [...face.full])))) fits.push({ family: family.family, library: true });
			}
			return fits;
		};
		entry.tracks = [...tracks]
			.map(([id, track]) => ({ id, lines: track.lines, samples: track.samples, fits: fitsOf(track.chars) }))
			.sort((a, b) => a.id - b.id);
		entry.chars = chars(drawn);
		if (details) {
			const detail = details.get(entry.key) ?? { samples: [] };
			for (const sample of samples) if (detail.samples.length < MAX_FONT_SAMPLES && !detail.samples.includes(sample)) detail.samples.push(sample);
			if (!detail.preview && previews) {
				const upright = faces.find((face) => normalizeFontName(face.family) === entry.key && !face.bold && !face.italic && face.path);
				const member = members.find((font) => font.path === upright?.path) ?? members[0];
				const id = member && keepPreview(previews, member.path, member.hash);
				if (id) detail.preview = id;
			}
			details.set(entry.key, detail);
		}
		out.push(entry);
	}
	return out;
}

/** The fonts one video's ASS tracks use that it does not carry, and text the fonts it carries cannot draw, read from its whole subtitle text. */
export async function checkFileFonts(
	path: string,
	tempDir: string,
	signal?: AbortSignal,
	fontGroup?: string,
	library: readonly CandidateFamily[] = [],
	previews?: FontPreviews,
): Promise<CheckedFile> {
	const identified = await identifyMatroska(path, signal);
	const tracks = (identified.tracks ?? []).filter((t) => t.type === "audio" || t.type === "subtitles");
	const file: FontCheckFile = { path, fileName: basename(path), families: [], missing: [], tracks: tracks.map(auditTrack) };
	const spellings = new Map<string, string>();
	const details = new Map<string, GapDetail>();
	const fontDetails = new Map<string, FontDetail>();
	const ass = tracks.filter((t) => t.type === "subtitles" && isAssCodec(t.properties.codec_id));
	// A video without ASS still has fonts to read when it carries some, as none of them is used.
	const carriesFonts = (identified.attachments ?? []).some((a) => FONT_EXTS.has(extname(a.file_name).toLowerCase()));
	if (!ass.length && !carriesFonts) return { file, spellings, details };

	const dir = join(tempDir, randomUUID());
	mkdirSync(dir, { recursive: true });
	try {
		const fonts = await readInputFonts(path, -1, join(dir, "fonts"), signal);
		file.families = [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
		const attached = new Set(fonts.flatMap((f) => f.names));
		// One mkvextract pass reads every ASS track, as the file is read through once either way.
		const outOf = (id: number) => join(dir, `track_${id}.ass`);
		const extract = ass.length
			? await run(["mkvextract", path, "tracks", ...ass.map((t) => `${t.id}:${outOf(t.id)}`)], { signal })
			: { code: 0, stdout: "", stderr: "" };
		if (signal?.aborted) throw new CancelledError();
		if (extract.code !== 0 && extract.code !== 1) {
			file.error = `Could not read its subtitles: ${(extract.stderr || extract.stdout).trim().slice(-200)}`;
			return { file, spellings, details };
		}
		const faces = await readCarriedFaces(fonts, fontGroup, signal);
		const used = new Set<string>();
		const gapsByTrack = new Map<number, GlyphGap[]>();
		const texts = new Map<number, string>();
		for (const track of ass) {
			if (!existsSync(outOf(track.id))) continue;
			const text = readFileSync(outOf(track.id), "utf-8");
			texts.set(track.id, text);
			for (const name of extractUsedFonts(text)) used.add(name);
			for (const [key, name] of assFontSpellings(text)) if (!spellings.has(key)) spellings.set(key, name);
			const gaps = findGlyphGaps(text, (font, bold, italic) => faceCoverage(faces, font, bold, italic));
			if (gaps.length) gapsByTrack.set(track.id, gaps);
		}
		file.missing = [...used].filter((name) => !attached.has(name)).sort();
		// Fonts are only called unused when every subtitle track could be read.
		if (texts.size === ass.length) {
			const unused = unusedFamilies(fonts, [...texts.values()]);
			if (unused.length) file.unused = unused;
		}
		if (gapsByTrack.size) {
			const read = fileGaps(gapsByTrack, faces, texts, library);
			file.gaps = read.gaps;
			for (const [key, detail] of read.details) details.set(key, detail);
		}
		if (fonts.length) file.fonts = fileFonts(fonts, faces, usageByName(texts), spellings, library, fontDetails, previews);
		return { file, spellings, details, fontDetails };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Checks every video, two at a time as each is read through from disk. */
export async function checkFolderFonts(
	folder: string,
	paths: string[],
	tempDir: string,
	onProgress: (done: number, current: string) => void,
	signal?: AbortSignal,
	/** The font group Rabbit makes its faces from, to know its older faces by. */
	fontGroup?: string,
	previews?: FontPreviews,
): Promise<FontCheckResult> {
	let done = 0;
	const spellings = new Map<string, string>();
	const details = new Map<string, GapDetail>();
	const fontDetails = new Map<string, FontDetail>();
	const library = await readLibraryFamilies(signal);
	const files = await mapPool(paths, 2, async (path) => {
		onProgress(done, basename(path));
		let checked: FontCheckFile;
		try {
			const result = await checkFileFonts(path, tempDir, signal, fontGroup, library, previews);
			for (const [key, detail] of result.fontDetails ?? []) {
				const seen = fontDetails.get(key);
				if (!seen) fontDetails.set(key, detail);
				else {
					for (const sample of detail.samples) if (seen.samples.length < MAX_FONT_SAMPLES && !seen.samples.includes(sample)) seen.samples.push(sample);
					seen.preview ??= detail.preview;
				}
			}
			for (const [key, name] of result.spellings) if (!spellings.has(key)) spellings.set(key, name);
			for (const [key, detail] of result.details) {
				const seen = details.get(key);
				if (!seen) details.set(key, detail);
				else for (const sample of detail.samples) if (seen.samples.length < 3 && !seen.samples.includes(sample)) seen.samples.push(sample);
			}
			checked = result.file;
		} catch (error) {
			if (error instanceof CancelledError || signal?.aborted) throw new CancelledError();
			checked = { path, fileName: basename(path), families: [], missing: [], tracks: [], error: error instanceof Error ? error.message : String(error) };
		}
		onProgress(++done, basename(path));
		return checked;
	});
	return summarizeFontCheck(folder, files, spellings, details, library, fontDetails, previews);
}

export function summarizeFontCheck(
	folder: string,
	files: FontCheckFile[],
	spellings: Map<string, string>,
	details: Map<string, GapDetail> = new Map(),
	library: readonly CandidateFamily[] = [],
	fontDetails: Map<string, FontDetail> = new Map(),
	previews?: FontPreviews,
): FontCheckResult {
	const missing = new Map<string, FontCheckMissing>();
	for (const file of files) {
		for (const key of file.missing) {
			const entry = missing.get(key) ?? { key, name: spellings.get(key) ?? key, files: 0, ...(isWindowsFont(key) ? { windows: true } : {}) };
			entry.files++;
			missing.set(key, entry);
		}
	}
	const families = new Map<string, number>();
	for (const file of files) for (const family of file.families) families.set(family, (families.get(family) ?? 0) + 1);
	const carried = [...families].map(([family, count]) => ({ family, files: count })).sort((a, b) => b.files - a.files || a.family.localeCompare(b.family));
	for (const entry of missing.values()) {
		const closest = closestFamily(entry.name, carried);
		if (closest) entry.closest = closest;
	}
	return {
		folder,
		files,
		missing: [...missing.values()].sort((a, b) => b.files - a.files || a.name.localeCompare(b.name)),
		...(files.some((file) => file.gaps?.length) ? { gaps: summarizeGaps(files, details, library) } : {}),
		...(files.some((file) => file.unused?.length) ? { unused: summarizeUnused(files) } : {}),
		...(files.some((file) => file.fonts?.length) ? { fonts: summarizeFonts(files, fontDetails, library, previews, details) } : {}),
		families: carried,
	};
}

/**
 * Every family across the folder, the ones that lack characters their lines
 * draw first, then the one taking the most space, with the lines drawn in it
 * by language and, for each language, the families that could draw them
 * instead. A family fits a video when it draws all of that language's text
 * there. The ones fitting the most videos come first, the ones the videos
 * carry before library ones, then the smallest. Characters a language's lines
 * draw that the font lacks come with the ways to draw just those, and the fix
 * to suggest.
 */
function summarizeFonts(
	files: FontCheckFile[],
	details: Map<string, FontDetail>,
	library: readonly CandidateFamily[],
	previews?: FontPreviews,
	gapDetails: Map<string, GapDetail> = new Map(),
): FontCheckFont[] {
	const sizeOf = new Map(library.map((family) => [normalizeFontName(family.family), family.library?.size ?? 0]));
	const fonts = new Map<string, FontCheckFont>();
	const sameFit = (a: { family: string; library?: unknown }, b: { family: string; library?: unknown }) =>
		normalizeFontName(a.family) === normalizeFontName(b.family) && !!a.library === !!b.library;
	const previewOf = (fit: { family: string; library?: unknown }) =>
		fit.library ? previews && libraryPreview(previews, fit.family) : details.get(normalizeFontName(fit.family))?.preview;
	const missingOf = new Map<FontCheckProblem, Set<number>>();
	const fallbacksOf = new Map<FontCheckFallback, { keep: Set<number>; left: Set<number> }>();
	/** The gaps of a font in one video that reach the tracks of a language, as that language's problem. */
	const addProblem = (lang: FontCheckFontLanguage, file: FontCheckFile, font: FontCheckFileFont, ids: Set<number>) => {
		const names = new Set(font.names.map(normalizeFontName));
		const hits = (file.gaps ?? [])
			.filter((gap) => names.has(gap.key.split("\n")[0]!))
			.map((gap) => ({ gap, at: gap.tracks.flatMap((id, i) => (ids.has(id) ? [i] : [])) }))
			.filter((hit) => hit.at.length);
		if (!hits.length) return;
		const problem = (lang.problem ??= { missing: "", lines: 0, files: 0, samples: [], gaps: [], fallbacks: [] });
		const missing = missingOf.get(problem) ?? new Set<number>();
		missingOf.set(problem, missing);
		problem.files++;
		for (const { gap, at } of hits) {
			problem.lines += gap.trackLines ? at.reduce((sum, i) => sum + gap.trackLines![i]!, 0) : gap.lines;
			for (const cp of codepoints(gap.missing)) missing.add(cp);
			if (!problem.gaps.includes(gap.key)) problem.gaps.push(gap.key);
			for (const sample of gapDetails.get(gap.key)?.samples ?? [])
				if (problem.samples.length < MAX_FONT_SAMPLES && !problem.samples.includes(sample)) problem.samples.push(sample);
		}
		if (hits.every((hit) => hit.gap.restorable)) problem.restorable = (problem.restorable ?? 0) + 1;
		// A family takes the text with missing characters of the video only when it fits every gap there.
		for (const fit of hits[0]!.gap.fits) {
			const all = hits.map((hit) => hit.gap.fits.find((f) => sameFit(f, fit)));
			if (all.some((f) => !f)) continue;
			let fallback = problem.fallbacks.find((l) => sameFit(l, fit));
			if (!fallback) {
				const preview = previewOf(fit);
				problem.fallbacks.push(
					(fallback = {
						family: fit.family,
						files: 0,
						...(fit.library ? { library: { size: sizeOf.get(normalizeFontName(fit.family)) ?? 0 } } : {}),
						...(preview ? { preview } : {}),
					}),
				);
			}
			fallback.files++;
			const sets = fallbacksOf.get(fallback) ?? { keep: new Set<number>(), left: new Set<number>() };
			fallbacksOf.set(fallback, sets);
			for (const f of all) {
				for (const cp of codepoints(f!.keep)) sets.keep.add(cp);
				for (const cp of codepoints(f!.left ?? "")) sets.left.add(cp);
			}
		}
	};
	for (const file of files) {
		for (const font of file.fonts ?? []) {
			let entry = fonts.get(font.key);
			if (!entry) {
				const detail = details.get(font.key);
				fonts.set(
					font.key,
					(entry = {
						key: font.key,
						family: font.family,
						files: 0,
						size: 0,
						languages: [],
						lines: 0,
						samples: detail?.samples ?? [],
						...(detail?.preview ? { preview: detail.preview } : {}),
					}),
				);
			}
			entry.files++;
			entry.size += font.size;
			if (font.rabbit) entry.rabbit = true;
			const byLanguage = new Map<string, FontCheckFileFont["tracks"]>();
			for (const track of font.tracks) {
				const language = file.tracks.find((t) => t.id === track.id)?.language || "und";
				byLanguage.set(language, [...(byLanguage.get(language) ?? []), track]);
			}
			for (const [language, tracks] of byLanguage) {
				let lang = entry.languages.find((l) => l.language === language);
				if (!lang) entry.languages.push((lang = { language, files: 0, lines: 0, samples: [], replacements: [] }));
				lang.files++;
				addProblem(lang, file, font, new Set(tracks.map((track) => track.id)));
				for (const track of tracks) {
					lang.lines += track.lines;
					entry.lines += track.lines;
					for (const sample of track.samples) if (lang.samples.length < MAX_FONT_SAMPLES && !lang.samples.includes(sample)) lang.samples.push(sample);
				}
				// With two tracks of the language, a family fits the video only when it draws both.
				for (const fit of tracks[0]!.fits.filter((fit) => tracks.every((track) => track.fits.some((f) => sameFit(f, fit))))) {
					let replacement = lang.replacements.find((r) => sameFit(r, fit));
					if (!replacement) {
						const preview = previewOf(fit);
						lang.replacements.push(
							(replacement = {
								family: fit.family,
								files: 0,
								...(fit.library ? { library: { size: sizeOf.get(normalizeFontName(fit.family)) ?? 0 } } : {}),
								...(preview ? { preview } : {}),
							}),
						);
					}
					replacement.files++;
				}
			}
		}
	}
	const byFit = (a: { family: string; files: number; library?: { size: number } }, b: typeof a) =>
		b.files - a.files || Number(!!a.library) - Number(!!b.library) || (a.library?.size ?? 0) - (b.library?.size ?? 0) || a.family.localeCompare(b.family);
	const hasProblem = (font: FontCheckFont) => font.languages.some((lang) => lang.problem);
	return [...fonts.values()]
		.map((font) => {
			for (const lang of font.languages) {
				lang.replacements.sort(byFit);
				const problem = lang.problem;
				if (!problem) continue;
				problem.missing = chars(missingOf.get(problem)!);
				for (const fallback of problem.fallbacks) {
					const { keep, left } = fallbacksOf.get(fallback)!;
					if (keep.size) fallback.keep = chars(keep);
					if (left.size) fallback.left = chars(left);
				}
				// Ones that leave nothing undrawn first.
				problem.fallbacks.sort((a, b) => Number(!!a.left) - Number(!!b.left) || byFit(a, b));
				const suggestion = suggestFix(font, lang, problem);
				if (suggestion) problem.suggestion = suggestion;
			}
			font.languages.sort((a, b) => Number(!a.problem) - Number(!b.problem) || b.lines - a.lines || a.language.localeCompare(b.language));
			return font;
		})
		.sort((a, b) => Number(hasProblem(b)) - Number(hasProblem(a)) || b.size - a.size || a.family.localeCompare(b.family));
}

/**
 * The fix to suggest for characters a language's lines draw in a font that
 * lacks them. The font's own characters Rabbit cut out come first, as nothing
 * looks different. Lacking fallback, all the language's lines in the font go
 * to another font, so they look alike. Lacking only symbols or punctuation,
 * just the text with them goes. A font the videos carry adds no size, so it
 * comes before a library one. Of those, the one most like the font by name,
 * then the one fitting the most videos.
 */
function suggestFix(font: FontCheckFont, lang: FontCheckFontLanguage, problem: FontCheckProblem): FontCheckChoice | undefined {
	if (problem.restorable === problem.files) return { kind: "restore" };
	const pick = (list: { family: string; files: number; library?: unknown }[], library: boolean, files: number) =>
		closestFamily(
			font.family,
			list.filter((f) => !!f.library === library && f.files === files),
		);
	const replace = (library: boolean): FontCheckChoice | undefined => {
		const family = font.rabbit ? undefined : pick(lang.replacements, library, lang.files);
		return family ? { kind: "replace", family } : undefined;
	};
	const fallback = (library: boolean): FontCheckChoice | undefined => {
		const family = pick(
			problem.fallbacks.filter((f) => !f.left),
			library,
			problem.files,
		);
		return family ? { kind: "fallback", family } : undefined;
	};
	return [...problem.missing].some((ch) => /\p{L}/u.test(ch))
		? (replace(false) ?? fallback(false) ?? replace(true) ?? fallback(true))
		: (fallback(false) ?? replace(false) ?? fallback(true) ?? replace(true));
}

/** Each unused family across the folder, the one taking the most space first. */
function summarizeUnused(files: FontCheckFile[]): FontCheckUnused[] {
	const unused = new Map<string, FontCheckUnused>();
	for (const file of files) {
		for (const family of file.unused ?? []) {
			const entry = unused.get(family.key) ?? { key: family.key, family: family.family, files: 0, size: 0 };
			entry.files++;
			entry.size += family.size;
			unused.set(family.key, entry);
		}
	}
	return [...unused.values()].sort((a, b) => b.size - a.size || a.family.localeCompare(b.family));
}

const SCRIPT_NAMES: Record<string, ScriptName> = {
	Latin: "latin",
	Cyrillic: "cyrillic",
	Greek: "greek",
	Arabic: "arabic",
	Hebrew: "hebrew",
	Thai: "thai",
	Devanagari: "devanagari",
	Korean: "korean",
	CJK: "chinese",
};

/**
 * Each gap across the folder, with the families that can draw its text. Ones
 * that leave nothing undrawn come first, then carried ones, those fitting the
 * most videos first, then library ones, a face the group keeps for the script
 * or the subtitles' language first, then the smallest.
 */
function summarizeGaps(files: FontCheckFile[], details: Map<string, GapDetail>, library: readonly CandidateFamily[]): FontCheckGap[] {
	const sizeOf = new Map(library.map((family) => [normalizeFontName(family.family), family.library]));
	const gaps = new Map<string, FontCheckGap & { missingSet: Set<number> }>();
	const sets = new Map<string, { left: Set<number>; keep: Set<number> }>();
	for (const file of files) {
		for (const gap of file.gaps ?? []) {
			const detail = details.get(gap.key) ?? { font: gap.key.split("\n")[0]!, script: gap.key.split("\n")[1] ?? "", samples: [] };
			let entry = gaps.get(gap.key);
			if (!entry)
				gaps.set(gap.key, (entry = { key: gap.key, ...detail, missing: "", files: 0, lines: 0, languages: [], fallbacks: [], missingSet: new Set() }));
			entry.files++;
			entry.lines += gap.lines;
			if (gap.restorable) entry.restorable = (entry.restorable ?? 0) + 1;
			for (const cp of codepoints(gap.missing)) entry.missingSet.add(cp);
			for (const id of gap.tracks) {
				const language = file.tracks.find((t) => t.id === id)?.language || "und";
				if (!entry.languages.includes(language)) entry.languages.push(language);
			}
			for (const fit of gap.fits) {
				let fallback = entry.fallbacks.find((f) => normalizeFontName(f.family) === normalizeFontName(fit.family) && !!f.library === !!fit.library);
				if (!fallback) {
					const size = fit.library ? (sizeOf.get(normalizeFontName(fit.family))?.size ?? 0) : 0;
					entry.fallbacks.push((fallback = { family: fit.family, files: 0, ...(fit.library ? { library: { size } } : {}) }));
				}
				fallback.files++;
				const key = `${gap.key}\n${fallback.family}\n${!!fit.library}`;
				const set = sets.get(key) ?? { left: new Set<number>(), keep: new Set<number>() };
				for (const cp of codepoints(fit.left ?? "")) set.left.add(cp);
				for (const cp of codepoints(fit.keep)) set.keep.add(cp);
				sets.set(key, set);
			}
		}
	}
	return [...gaps.values()]
		.map(({ missingSet, ...gap }) => {
			const preferred = new Set(
				gap.languages.flatMap((lang) => faceCandidateKeys(lang, SCRIPT_NAMES[gap.script] ?? "latin")).filter((k) => k !== "latin" && k !== "default"),
			);
			const rank = (f: FontCheckFallback) =>
				!f.library ? 0 : (sizeOf.get(normalizeFontName(f.family))?.keys ?? []).some((k) => preferred.has(k.toLowerCase())) ? 1 : 2;
			for (const fallback of gap.fallbacks) {
				const set = sets.get(`${gap.key}\n${fallback.family}\n${!!fallback.library}`)!;
				if (set.left.size) fallback.left = chars(set.left);
				if (set.keep.size) fallback.keep = chars(set.keep);
			}
			const fallbacks = gap.fallbacks.sort(
				(a, b) =>
					Number(!!a.left) - Number(!!b.left) ||
					rank(a) - rank(b) ||
					b.files - a.files ||
					(a.library?.size ?? 0) - (b.library?.size ?? 0) ||
					a.family.localeCompare(b.family),
			);
			return { ...gap, missing: chars(missingSet), fallbacks };
		})
		.sort((a, b) => b.files - a.files || b.lines - a.lines || a.font.localeCompare(b.font));
}

type FontKind = "sans" | "serif" | "mono" | "script" | "display";

const KNOWN_KINDS: Record<string, FontKind> = {
	arial: "sans",
	calibri: "sans",
	candara: "sans",
	corbel: "sans",
	tahoma: "sans",
	verdana: "sans",
	helvetica: "sans",
	"segoe ui": "sans",
	"trebuchet ms": "sans",
	"century gothic": "sans",
	"franklin gothic medium": "sans",
	"lucida sans unicode": "sans",
	"microsoft sans serif": "sans",
	"book antiqua": "serif",
	"bookman old style": "serif",
	cambria: "serif",
	constantia: "serif",
	garamond: "serif",
	georgia: "serif",
	"palatino linotype": "serif",
	sylfaen: "serif",
	"times new roman": "serif",
	"courier new": "mono",
	consolas: "mono",
	"lucida console": "mono",
	"comic sans ms": "script",
	gabriola: "script",
	"monotype corsiva": "script",
	"segoe print": "script",
	"segoe script": "script",
	impact: "display",
	"arial black": "display",
};

const STYLE_WORDS =
	/\b(?:bold|italic|oblique|regular|book|roman|light|thin|hairline|medium|black|heavy|semi ?bold|demi ?bold|extra ?bold|ultra ?bold|extra ?light|ultra ?light|condensed|cond|narrow|bd|bi|it|lt|md|std|pro|mt|ms)\b/g;

/** "Arial-BoldItalic" as "arial", so faces of one family read alike. */
function fontStem(name: string): string {
	return normalizeFontName(name.replace(/([a-z])([A-Z])/g, "$1 $2"))
		.replace(/[-_]+/g, " ")
		.replace(STYLE_WORDS, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** What kind of letters a font draws, guessed from its name. */
export function fontKind(name: string): FontKind | undefined {
	const key = normalizeFontName(name);
	if (KNOWN_KINDS[key]) return KNOWN_KINDS[key];
	const stem = fontStem(name);
	if (KNOWN_KINDS[stem]) return KNOWN_KINDS[stem];
	if (/mono|code|courier|consol|typewriter/.test(stem)) return "mono";
	if (/script|hand|brush|comic|marker|callig|cursive|\bpen\b|print|chalk|crayon/.test(stem)) return "script";
	if (/sans|gothic|grotesk|grotesque|\bui\b/.test(stem)) return "sans";
	if (/serif|antiqua|garamond|times|mincho|\bsong\b|\bming\b|\bslab\b/.test(stem)) return "serif";
	return undefined;
}

/**
 * The carried family most like a missing font, from its name alone: the same
 * family in another weight first, then one of the same kind, then the one most
 * videos carry, which is usually the dialogue font.
 */
export function closestFamily(name: string, families: { family: string; files: number }[]): string | undefined {
	const key = normalizeFontName(name);
	const candidates = families.filter((f) => normalizeFontName(f.family) !== key);
	if (!candidates.length) return undefined;
	const stem = fontStem(name);
	const kind = fontKind(name);
	const score = (family: string) => {
		const other = fontStem(family);
		if (stem && other && (stem === other || stem.startsWith(`${other} `) || other.startsWith(`${stem} `))) return 2;
		if (kind && fontKind(family) === kind) return 1;
		// Liberation Sans is closer to Liberation Mono than a font of another maker.
		return stem && other && stem.split(" ")[0] === other.split(" ")[0] ? 0.5 : 0;
	};
	let best = candidates[0]!;
	let bestScore = score(best.family);
	for (const candidate of candidates.slice(1)) {
		const s = score(candidate.family);
		if (s > bestScore) [best, bestScore] = [candidate, s];
	}
	return best.family;
}

/** The fallback that gives a font Rabbit cut down its characters back, in place of another font. */
export const RESTORE = "__restore__";

export interface FontCheckUpload extends SubtitleFileFontSource {
	key: string;
}

/** Every face of each family, so a family's bold and italic files travel together. */
function byFamily(fonts: SubtitleFileFontSource[]): Map<string, SubtitleFileFontSource[]> {
	const families = new Map<string, SubtitleFileFontSource[]>();
	for (const font of fonts) {
		const key = normalizeFontName(font.family);
		families.set(key, [...(families.get(key) ?? []), font]);
	}
	return families;
}

/**
 * One repair per video that a chosen fix applies to. An uploaded font, or a
 * library font that already has the missing name, is attached to the videos
 * missing its font. A mapping points the subtitles at a family the video
 * carries. A video that lacks it gets the uploaded or library font of that
 * family attached instead. A fallback draws text a carried font cannot in a
 * family the video carries that can, or in a library family it lacks, which
 * is attached. Unused families chosen for removal leave every video that
 * carries them unused, unless another fix of that video points text at them.
 * Videos a fix cannot reach are left as they are.
 */
export function buildFontCheckPlans(
	result: FontCheckResult,
	request: Pick<FontCheckJobRequest, "maps" | "replaceTarget"> & Partial<Pick<FontCheckJobRequest, "library" | "fallbacks" | "remove" | "replace">>,
	uploads: FontCheckUpload[],
	workRoot: string,
	library: SubtitleFileFontSource[] = [],
): { plans: RepairPlan[]; unreachable: { fileName: string; font: string; to: string }[] } {
	const nameOf = new Map(result.missing.map((m) => [m.key, m.name]));
	const uploadByKey = new Map(uploads.map((u) => [u.key, u]));
	const uploadByFamily = byFamily(uploads);
	const libraryByFamily = byFamily(library);
	const plans: RepairPlan[] = [];
	const unreachable: { fileName: string; font: string; to: string }[] = [];
	const gapOf = new Map((result.gaps ?? []).map((g) => [g.key, g]));
	for (const file of result.files) {
		if (file.error || (!file.missing.length && !file.gaps?.length && !file.unused?.length && !file.fonts?.length)) continue;
		const attach = new Map<string, SubtitleFileFontSource>();
		const maps: { from: string; to: string; tracks?: number[] }[] = [];
		const fallbacks: { from: string; to: string; chars: string; keep: string; tracks?: number[] }[] = [];
		let restore = false;
		// The tracks whose text in a font all goes to another font, by name, so their gaps go with it.
		const replacedTracks = new Map<string, Set<number>>();
		const replacedAttachments: { id: number; fileName: string }[] = [];
		for (const font of file.fonts ?? []) {
			const chosen = (request.replace ?? []).filter((r) => r.key === font.key);
			if (!chosen.length || font.rabbit) continue;
			const moved = new Set<number>();
			for (const { language, to: wanted } of chosen) {
				const tracks = font.tracks.filter((track) => (file.tracks.find((t) => t.id === track.id)?.language || "und") === language);
				if (!tracks.length) continue;
				const target = normalizeFontName(wanted);
				const fit = tracks[0]!.fits.find((f) => normalizeFontName(f.family) === target);
				const fitsAll = !!fit && tracks.every((track) => track.fits.some((f) => normalizeFontName(f.family) === target && !!f.library === !!fit.library));
				const brought = libraryByFamily.get(target);
				let to: string;
				if (fitsAll && !fit.library) to = fit.family;
				else if (fitsAll && brought) {
					to = brought[0]!.family;
					for (const face of brought) attach.set(face.path, face);
				} else {
					unreachable.push({ fileName: file.fileName, font: font.family, to: wanted });
					continue;
				}
				const ids = tracks.map((track) => track.id);
				for (const name of font.names) {
					maps.push({ from: name, to, tracks: ids });
					const set = replacedTracks.get(normalizeFontName(name)) ?? new Set<number>();
					for (const id of ids) set.add(id);
					replacedTracks.set(normalizeFontName(name), set);
				}
				for (const id of ids) moved.add(id);
			}
			// A family is removed once no track draws text in it.
			if (font.tracks.every((track) => moved.has(track.id))) replacedAttachments.push(...font.attachments);
		}
		const languageOf = (id: number) => file.tracks.find((t) => t.id === id)?.language || "und";
		for (const gap of file.gaps ?? []) {
			const folderGap = gapOf.get(gap.key);
			const replaced = replacedTracks.get(gap.key.split("\n")[0]!);
			if (!folderGap) continue;
			for (const chosen of (request.fallbacks ?? []).filter((f) => f.key === gap.key)) {
				// A fix for one language reaches only its tracks, and lines already moved to another font need none.
				const tracks = gap.tracks.filter((id) => (!chosen.language || languageOf(id) === chosen.language) && !replaced?.has(id));
				if (!tracks.length) continue;
				if (chosen.to === RESTORE) {
					if (gap.restorable) restore = true;
					else unreachable.push({ fileName: file.fileName, font: folderGap.font, to: folderGap.font });
					continue;
				}
				const target = normalizeFontName(chosen.to);
				const fit = gap.fits.find((f) => normalizeFontName(f.family) === target);
				const brought = libraryByFamily.get(target);
				const only = chosen.language ? { tracks } : {};
				if (fit && !fit.library) fallbacks.push({ from: folderGap.font, to: fit.family, chars: gap.missing, keep: fit.keep, ...only });
				else if (fit && brought) {
					fallbacks.push({ from: folderGap.font, to: brought[0]!.family, chars: gap.missing, keep: fit.keep, ...only });
					for (const font of brought) attach.set(font.path, font);
				} else unreachable.push({ fileName: file.fileName, font: folderGap.font, to: chosen.to });
			}
		}
		for (const key of file.missing) {
			const upload = uploadByKey.get(key);
			if (upload) {
				attach.set(upload.path, upload);
				continue;
			}
			const fromLibrary = request.library?.find((l) => l.key === key);
			if (fromLibrary) {
				for (const font of libraryByFamily.get(normalizeFontName(fromLibrary.family)) ?? []) attach.set(font.path, font);
				continue;
			}
			const map = request.maps.find((m) => m.key === key);
			if (!map) continue;
			const target = normalizeFontName(map.to);
			const carried = file.families.find((family) => normalizeFontName(family) === target);
			const brought = uploadByFamily.get(target) ?? libraryByFamily.get(target);
			if (carried) maps.push({ from: nameOf.get(key) ?? key, to: carried });
			else if (brought) {
				maps.push({ from: nameOf.get(key) ?? key, to: brought[0]!.family });
				for (const font of brought) attach.set(font.path, font);
			} else unreachable.push({ fileName: file.fileName, font: nameOf.get(key) ?? key, to: map.to });
		}
		// A family another fix of the video points text at is in use after all.
		const pointedAt = new Set([...maps, ...fallbacks].map((fix) => normalizeFontName(fix.to)));
		const keptFor = (fileName: string) => {
			const family = file.fonts?.find((font) => font.attachments.some((a) => a.fileName === fileName));
			return !!family && pointedAt.has(family.key);
		};
		const remove = [
			...(file.unused ?? []).filter((family) => request.remove?.includes(family.key) && !pointedAt.has(family.key)).flatMap((family) => family.attachments),
			...replacedAttachments.filter((a) => !keptFor(a.fileName)),
		].filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i);
		if (!maps.length && !attach.size && !fallbacks.length && !restore && !remove.length) continue;

		const workDir = join(workRoot, randomUUID());
		mkdirSync(workDir, { recursive: true });
		const taken = new Set<string>();
		const attachments: SubtitleAddFont[] = [...attach.values()].map((font) => {
			let fileName = font.fileName;
			for (let n = 2; taken.has(fileName.toLowerCase()); n++) fileName = fileName.replace(/(\.[^.]+)$/, `_${n}$1`);
			taken.add(fileName.toLowerCase());
			const copy = join(workDir, fileName);
			copyFileSync(font.path, copy);
			return { file: copy, fileName, names: font.names };
		});
		plans.push(
			sanitizeRepairPlan({
				targetPath: file.path,
				replaceTarget: request.replaceTarget,
				tracks: file.tracks
					.filter((track) => track.type === "subtitles")
					.map((track, order) => ({
						source: "target",
						trackId: track.id,
						mode: "copy",
						order,
						title: track.title,
						language: track.language,
						compression: "preserve",
						isDefault: track.isDefault,
						isForced: track.isForced,
						isEnabled: track.isEnabled,
						isHearingImpaired: track.isHearingImpaired,
						isOriginal: track.isOriginal,
						isCommentary: track.isCommentary,
					})),
				fontFix: { maps, ...(fallbacks.length ? { fallbacks } : {}), ...(remove.length ? { remove } : {}), attachments, workDir },
				// The font pass gives a font Rabbit cut down the characters the text needs from its full copy.
				...(restore ? { fonts: { rebuild: true as const, subset: true } } : {}),
			}),
		);
	}
	return { plans, unreachable };
}
