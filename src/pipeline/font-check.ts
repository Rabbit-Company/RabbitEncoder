import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "fs";
import { basename, extname, join } from "path";
import { randomUUID } from "crypto";
import { mapPool } from "../core/concurrency";
import { CancelledError, run } from "../core/process";
import type {
	FontCheckFallback,
	FontCheckFile,
	FontCheckFileGap,
	FontCheckFileUnused,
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
import { applyFontFallbacks, findGlyphGaps, undrawnByLine, type GlyphGap } from "../subtitles/glyph-fallback";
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

export interface CheckedFile {
	file: FontCheckFile;
	spellings: Map<string, string>;
	details: Map<string, GapDetail>;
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
			if (!entry) merged.set(key, (entry = { key, tracks: [], lines: 0, missing: "", has: "", fits: [], needed: new Set(), missingSet: new Set() }));
			entry.tracks.push(trackId);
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
		for (const candidate of candidates) {
			if (candidate.faces.some((face) => face.names.includes(font))) continue;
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

/** The fonts one video's ASS tracks use that it does not carry, and text the fonts it carries cannot draw, read from its whole subtitle text. */
export async function checkFileFonts(
	path: string,
	tempDir: string,
	signal?: AbortSignal,
	fontGroup?: string,
	library: readonly CandidateFamily[] = [],
): Promise<CheckedFile> {
	const identified = await identifyMatroska(path, signal);
	const tracks = (identified.tracks ?? []).filter((t) => t.type === "audio" || t.type === "subtitles");
	const file: FontCheckFile = { path, fileName: basename(path), families: [], missing: [], tracks: tracks.map(auditTrack) };
	const spellings = new Map<string, string>();
	const details = new Map<string, GapDetail>();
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
		return { file, spellings, details };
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
): Promise<FontCheckResult> {
	let done = 0;
	const spellings = new Map<string, string>();
	const details = new Map<string, GapDetail>();
	const library = await readLibraryFamilies(signal);
	const files = await mapPool(paths, 2, async (path) => {
		onProgress(done, basename(path));
		let checked: FontCheckFile;
		try {
			const result = await checkFileFonts(path, tempDir, signal, fontGroup, library);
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
	return summarizeFontCheck(folder, files, spellings, details, library);
}

export function summarizeFontCheck(
	folder: string,
	files: FontCheckFile[],
	spellings: Map<string, string>,
	details: Map<string, GapDetail> = new Map(),
	library: readonly CandidateFamily[] = [],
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
		families: carried,
	};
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
				const language = file.tracks.find((t) => t.id === id)?.language;
				if (language && !entry.languages.includes(language)) entry.languages.push(language);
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
		return kind && fontKind(family) === kind ? 1 : 0;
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
	request: Pick<FontCheckJobRequest, "maps" | "replaceTarget"> & Partial<Pick<FontCheckJobRequest, "library" | "fallbacks" | "remove">>,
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
		if (file.error || (!file.missing.length && !file.gaps?.length && !file.unused?.length)) continue;
		const attach = new Map<string, SubtitleFileFontSource>();
		const maps: { from: string; to: string }[] = [];
		const fallbacks: { from: string; to: string; chars: string; keep: string }[] = [];
		let restore = false;
		for (const gap of file.gaps ?? []) {
			const chosen = request.fallbacks?.find((f) => f.key === gap.key);
			const folderGap = gapOf.get(gap.key);
			if (!chosen || !folderGap) continue;
			if (chosen.to === RESTORE) {
				if (gap.restorable) restore = true;
				else unreachable.push({ fileName: file.fileName, font: folderGap.font, to: folderGap.font });
				continue;
			}
			const target = normalizeFontName(chosen.to);
			const fit = gap.fits.find((f) => normalizeFontName(f.family) === target);
			const brought = libraryByFamily.get(target);
			if (fit && !fit.library) fallbacks.push({ from: folderGap.font, to: fit.family, chars: gap.missing, keep: fit.keep });
			else if (fit && brought) {
				fallbacks.push({ from: folderGap.font, to: brought[0]!.family, chars: gap.missing, keep: fit.keep });
				for (const font of brought) attach.set(font.path, font);
			} else unreachable.push({ fileName: file.fileName, font: folderGap.font, to: chosen.to });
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
		const remove = (file.unused ?? [])
			.filter((family) => request.remove?.includes(family.key) && !pointedAt.has(family.key))
			.flatMap((family) => family.attachments);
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
