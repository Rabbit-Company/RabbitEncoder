import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { basename, join } from "path";
import { randomUUID } from "crypto";
import { mapPool } from "../core/concurrency";
import { CancelledError, run } from "../core/process";
import type {
	FontCheckFallback,
	FontCheckFile,
	FontCheckFileGap,
	FontCheckGap,
	FontCheckJobRequest,
	FontCheckMissing,
	FontCheckResult,
	RepairPlan,
	SubtitleAddFont,
	SubtitleFileFontSource,
} from "../core/types";
import { originalPath, readOriginalMarker } from "../fonts/font-cut";
import { readFontMarks } from "../fonts/font-instance";
import { fontRegistry } from "../fonts/fonts";
import { isRabbitGroupFace } from "../fonts/inject";
import { legacyRecipe } from "../fonts/rabbit-faces";
import { readFontCoverage } from "../fonts/glyph-coverage";
import { faceCandidateKeys, type ScriptName } from "../fonts/script-detect";
import { extractUsedFonts, normalizeFontName } from "../subtitles/ass-classifier";
import { findGlyphGaps, type GlyphGap } from "../subtitles/glyph-fallback";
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

/** The characters of the face libass would pick for a name, bold and italic: the face of that name closest in style. */
function faceCoverage(faces: CarriedFace[], font: string, bold: boolean, italic: boolean): Set<number> | undefined {
	let best: CarriedFace | undefined;
	let bestScore = Infinity;
	for (const face of faces) {
		if (!face.names.includes(font)) continue;
		const score = Number(face.bold !== bold) + Number(face.italic !== italic);
		if (score < bestScore) [best, bestScore] = [face, score];
	}
	return best?.codepoints;
}

/**
 * Each gap of one video as the folder sees it, with the families the video
 * carries that can draw the missing characters. A face Rabbit made or cut
 * down is judged by its source, as a fix makes it again for the new text. So
 * a font that lacks characters only because Rabbit cut them out gets them
 * back instead.
 */
export function fileGaps(gapsByTrack: Map<number, GlyphGap[]>, faces: CarriedFace[]): { gaps: FontCheckFileGap[]; details: Map<string, GapDetail> } {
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
	const families = new Map<string, { family: string; full: Set<number> }>();
	for (const face of faces) {
		const key = normalizeFontName(face.family);
		const entry = families.get(key) ?? { family: face.family, full: new Set<number>() };
		for (const cp of face.full) entry.full.add(cp);
		families.set(key, entry);
	}
	const gaps: FontCheckFileGap[] = [];
	for (const { needed, missingSet, ...gap } of merged.values()) {
		const font = gap.key.split("\n")[0]!;
		const own = new Set<number>();
		for (const face of faces) if (face.names.includes(font)) for (const cp of face.full) own.add(cp);
		const has = [...needed].filter((cp) => own.has(cp) && !missingSet.has(cp));
		gap.missing = chars(missingSet);
		gap.has = chars(has);
		// Each face of the name has to get them back, as the one libass picks depends on bold and italic.
		const named = faces.filter((face) => face.names.includes(font));
		if (named.length && named.every((face) => [...missingSet].every((cp) => face.full.has(cp)))) gap.restorable = true;
		for (const [key, family] of families) {
			if (key === font || faces.some((f) => normalizeFontName(f.family) === key && f.names.includes(font))) continue;
			if (![...missingSet].every((cp) => family.full.has(cp))) continue;
			gap.fits.push({ family: family.family, keep: chars(has.filter((cp) => !family.full.has(cp))) });
		}
		gaps.push(gap);
	}
	return { gaps, details };
}

/** The fonts one video's ASS tracks use that it does not carry, and text the fonts it carries cannot draw, read from its whole subtitle text. */
export async function checkFileFonts(path: string, tempDir: string, signal?: AbortSignal, fontGroup?: string): Promise<CheckedFile> {
	const identified = await identifyMatroska(path, signal);
	const tracks = (identified.tracks ?? []).filter((t) => t.type === "audio" || t.type === "subtitles");
	const file: FontCheckFile = { path, fileName: basename(path), families: [], missing: [], tracks: tracks.map(auditTrack) };
	const spellings = new Map<string, string>();
	const details = new Map<string, GapDetail>();
	const ass = tracks.filter((t) => t.type === "subtitles" && isAssCodec(t.properties.codec_id));
	if (!ass.length) return { file, spellings, details };

	const dir = join(tempDir, randomUUID());
	mkdirSync(dir, { recursive: true });
	try {
		const fonts = await readInputFonts(path, -1, join(dir, "fonts"), signal);
		file.families = [...new Set(fonts.map((f) => f.family))].sort((a, b) => a.localeCompare(b));
		const attached = new Set(fonts.flatMap((f) => f.names));
		// One mkvextract pass reads every ASS track, as the file is read through once either way.
		const outOf = (id: number) => join(dir, `track_${id}.ass`);
		const extract = await run(["mkvextract", path, "tracks", ...ass.map((t) => `${t.id}:${outOf(t.id)}`)], { signal });
		if (signal?.aborted) throw new CancelledError();
		if (extract.code !== 0 && extract.code !== 1) {
			file.error = `Could not read its subtitles: ${(extract.stderr || extract.stdout).trim().slice(-200)}`;
			return { file, spellings, details };
		}
		const faces = await readCarriedFaces(fonts, fontGroup, signal);
		const used = new Set<string>();
		const gapsByTrack = new Map<number, GlyphGap[]>();
		for (const track of ass) {
			if (!existsSync(outOf(track.id))) continue;
			const text = readFileSync(outOf(track.id), "utf-8");
			for (const name of extractUsedFonts(text)) used.add(name);
			for (const [key, name] of assFontSpellings(text)) if (!spellings.has(key)) spellings.set(key, name);
			const gaps = findGlyphGaps(text, (font, bold, italic) => faceCoverage(faces, font, bold, italic));
			if (gaps.length) gapsByTrack.set(track.id, gaps);
		}
		file.missing = [...used].filter((name) => !attached.has(name)).sort();
		if (gapsByTrack.size) {
			const read = fileGaps(gapsByTrack, faces);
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
	const files = await mapPool(paths, 2, async (path) => {
		onProgress(done, basename(path));
		let checked: FontCheckFile;
		try {
			const result = await checkFileFonts(path, tempDir, signal, fontGroup);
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
	const result = summarizeFontCheck(folder, files, spellings, details);
	await addLibraryFallbacks(result, signal);
	return result;
}

export function summarizeFontCheck(
	folder: string,
	files: FontCheckFile[],
	spellings: Map<string, string>,
	details: Map<string, GapDetail> = new Map(),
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
		...(files.some((file) => file.gaps?.length) ? { gaps: summarizeGaps(files, details) } : {}),
		families: carried,
	};
}

/** Each gap across the folder, with the carried families that fit, those fitting the most videos first. */
function summarizeGaps(files: FontCheckFile[], details: Map<string, GapDetail>): FontCheckGap[] {
	const gaps = new Map<string, FontCheckGap & { missingSet: Set<number> }>();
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
				const seen = entry.fallbacks.find((f) => normalizeFontName(f.family) === normalizeFontName(fit.family));
				if (seen) seen.files++;
				else entry.fallbacks.push({ family: fit.family, files: 1 });
			}
		}
	}
	return [...gaps.values()]
		.map(({ missingSet, ...gap }) => ({
			...gap,
			missing: chars(missingSet),
			fallbacks: gap.fallbacks.sort((a, b) => b.files - a.files || a.family.localeCompare(b.family)),
		}))
		.sort((a, b) => b.files - a.files || b.lines - a.lines || a.font.localeCompare(b.font));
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
 * Library families that draw every character a gap lacks, added after the
 * carried ones. A face the group keeps for the script, or for the track's
 * language, comes first, then the smallest.
 */
export async function addLibraryFallbacks(result: FontCheckResult, signal?: AbortSignal): Promise<void> {
	if (!result.gaps?.length) return;
	const families = new Map<string, { family: string; keys: Set<string>; paths: string[]; size: number }>();
	for (const group of fontRegistry.list()) {
		for (const face of group.faces) {
			if (face.italic) continue;
			const key = normalizeFontName(face.family);
			const entry = families.get(key) ?? { family: face.family, keys: new Set<string>(), paths: [], size: 0 };
			for (const k of face.keys) entry.keys.add(k);
			entry.paths.push(face.path);
			try {
				entry.size += Bun.file(face.path).size;
			} catch {
				/* a face that cannot be read adds nothing */
			}
			families.set(key, entry);
		}
	}
	for (const gap of result.gaps) {
		const missing = codepoints(gap.missing);
		const font = gap.key.split("\n")[0]!;
		const has = new Set<number>();
		for (const file of result.files) for (const fileGap of file.gaps ?? []) if (fileGap.key === gap.key) for (const cp of codepoints(fileGap.has)) has.add(cp);
		const preferred = new Set(
			gap.languages.flatMap((lang) => faceCandidateKeys(lang, SCRIPT_NAMES[gap.script] ?? "latin")).filter((k) => k !== "latin" && k !== "default"),
		);
		const found: (FontCheckFallback & { rank: number })[] = [];
		for (const [key, family] of families) {
			if (key === font || gap.fallbacks.some((f) => normalizeFontName(f.family) === key)) continue;
			const coverage = new Set<number>();
			for (const path of family.paths) for (const cp of (await readFontCoverage(path, signal))?.codepoints ?? []) coverage.add(cp);
			if (![...missing].every((cp) => coverage.has(cp))) continue;
			const keep = chars([...has].filter((cp) => !coverage.has(cp)));
			found.push({ family: family.family, files: 0, library: { size: family.size, keep }, rank: [...family.keys].some((k) => preferred.has(k)) ? 0 : 1 });
		}
		found.sort((a, b) => a.rank - b.rank || a.library!.keep.length - b.library!.keep.length || a.library!.size - b.library!.size);
		gap.fallbacks.push(...found.map(({ rank, ...fallback }) => fallback));
	}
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
 * is attached. Videos a fix cannot reach are left as they are.
 */
export function buildFontCheckPlans(
	result: FontCheckResult,
	request: Pick<FontCheckJobRequest, "maps" | "replaceTarget"> & Partial<Pick<FontCheckJobRequest, "library" | "fallbacks">>,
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
		if (file.error || (!file.missing.length && !file.gaps?.length)) continue;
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
			const fromLibrary = folderGap.fallbacks.find((f) => f.library && normalizeFontName(f.family) === target);
			const brought = libraryByFamily.get(target);
			if (fit) fallbacks.push({ from: folderGap.font, to: fit.family, chars: gap.missing, keep: fit.keep });
			else if (fromLibrary && brought && !file.families.some((family) => normalizeFontName(family) === target)) {
				fallbacks.push({ from: folderGap.font, to: brought[0]!.family, chars: gap.missing, keep: fromLibrary.library!.keep });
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
		if (!maps.length && !attach.size && !fallbacks.length && !restore) continue;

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
				fontFix: { maps, ...(fallbacks.length ? { fallbacks } : {}), attachments, workDir },
				// The font pass gives a font Rabbit cut down the characters the text needs from its full copy.
				...(restore ? { fonts: { rebuild: true as const, subset: true } } : {}),
			}),
		);
	}
	return { plans, unreachable };
}
