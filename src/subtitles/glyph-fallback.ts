import { normalizeFontName } from "./ass-classifier";
import { faceUsage } from "./face-usage";
import { assDialogueLines, drawnText, type AssPiece } from "./ass-runs";

const SCRIPTS: [string, RegExp][] = [
	["Latin", /\p{Script=Latin}/u],
	["Cyrillic", /\p{Script=Cyrillic}/u],
	["Greek", /\p{Script=Greek}/u],
	["Arabic", /\p{Script=Arabic}/u],
	["Hebrew", /\p{Script=Hebrew}/u],
	["Thai", /\p{Script=Thai}/u],
	["Devanagari", /\p{Script=Devanagari}/u],
	["Korean", /\p{Script=Hangul}/u],
	["CJK", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]/u],
];

/** The writing system a character belongs to, as a label for people. Punctuation, marks shared by scripts and the rest read as "Symbols". */
export function scriptLabel(cp: number): string {
	const ch = String.fromCodePoint(cp);
	return SCRIPTS.find(([, re]) => re.test(ch))?.[0] ?? "Symbols";
}

/** Characters a player draws no glyph for: spaces, controls, joiners and variation selectors. */
export function isInvisible(cp: number): boolean {
	const ch = String.fromCodePoint(cp);
	return /[\s\p{Cc}\p{Cf}]/u.test(ch) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

/** Text in one font that the font cannot draw, by font and writing system. */
export interface GlyphGap {
	/** Normalized font name. */
	font: string;
	/** The font as the subtitles write it. */
	name: string;
	script: string;
	/** Characters the font lacks. */
	missing: Set<number>;
	/** Every character of the text pieces with a missing one. */
	needed: Set<number>;
	/** Indexes of the lines it is in. */
	lines: Set<number>;
	/** A few of those lines as plain text. */
	samples: string[];
}

const MAX_SAMPLES = 3;

/**
 * Where text is drawn in a font that lacks its characters. `coverageOf`
 * gives the characters of the face a font name, bold and italic would use,
 * or undefined for a font the file does not carry, as that is a missing font,
 * not missing characters.
 */
export function findGlyphGaps(doc: string, coverageOf: (font: string, bold: boolean, italic: boolean) => Set<number> | undefined): GlyphGap[] {
	const gaps = new Map<string, GlyphGap>();
	for (const line of assDialogueLines(doc)) {
		const plain = line.pieces
			.filter((p) => p.kind === "text" && !p.drawing)
			.map((p) => drawnText(p.raw))
			.join("")
			.trim();
		for (const piece of line.pieces) {
			if (piece.kind !== "text" || piece.drawing) continue;
			const font = normalizeFontName(piece.font);
			const coverage = font ? coverageOf(font, piece.bold, piece.italic) : undefined;
			if (!coverage) continue;
			const text = drawnText(piece.raw);
			const chars = [...text].map((ch) => ch.codePointAt(0)!);
			const missing = chars.filter((cp) => !isInvisible(cp) && !coverage.has(cp));
			if (!missing.length) continue;
			// A piece that lacks characters of two scripts counts toward each.
			for (const script of new Set(missing.map(scriptLabel))) {
				const key = `${font}\n${script}`;
				let gap = gaps.get(key);
				if (!gap)
					gaps.set(
						key,
						(gap = { font, name: piece.font.trim().replace(/^@/, ""), script, missing: new Set(), needed: new Set(), lines: new Set(), samples: [] }),
					);
				for (const cp of missing) if (scriptLabel(cp) === script) gap.missing.add(cp);
				for (const cp of chars) if (!isInvisible(cp)) gap.needed.add(cp);
				if (!gap.lines.has(line.index) && gap.samples.length < MAX_SAMPLES && plain) gap.samples.push(plain.slice(0, 120));
				gap.lines.add(line.index);
			}
		}
	}
	return [...gaps.values()];
}

/** The characters each dialogue line draws in a carried font that lacks them, by line index. */
export function undrawnByLine(doc: string, coverageOf: (font: string, bold: boolean, italic: boolean) => Set<number> | undefined): Map<number, Set<number>> {
	const out = new Map<number, Set<number>>();
	for (const line of assDialogueLines(doc)) {
		for (const piece of line.pieces) {
			if (piece.kind !== "text" || piece.drawing) continue;
			const font = normalizeFontName(piece.font);
			const coverage = font ? coverageOf(font, piece.bold, piece.italic) : undefined;
			if (!coverage) continue;
			for (const ch of drawnText(piece.raw)) {
				const cp = ch.codePointAt(0)!;
				if (isInvisible(cp) || coverage.has(cp)) continue;
				let set = out.get(line.index);
				if (!set) out.set(line.index, (set = new Set()));
				set.add(cp);
			}
		}
	}
	return out;
}

/** Text in `from` holding any of `chars` is drawn in `to` instead, all but the characters in `keep`, which `from` draws and `to` does not. */
export interface FontFallback {
	from: string;
	to: string;
	chars: Set<number>;
	keep?: Set<number>;
}

/**
 * A piece of text cut into runs by the font each is drawn in. A missing
 * character goes to the fallback for it. The rest go to the fallback that
 * takes most of the piece, so a word is shaped in one font, except for
 * characters only the old font draws. Escapes and combining marks stay with
 * what comes before them.
 */
function fontRuns(raw: string, font: string, rules: readonly FontFallback[]): { font: string; text: string }[] {
	if (!rules.length) return [{ font, text: raw }];
	const tokens = raw.match(/\\[Nnh]|[\s\S]/gu) ?? [];
	const count = (rule: FontFallback) => tokens.filter((t) => rule.chars.has(t.codePointAt(0)!)).length;
	const main = rules.reduce((best, rule) => (count(rule) > count(best) ? rule : best));
	const runs: { font: string; text: string }[] = [];
	for (const token of tokens) {
		const cp = token.codePointAt(0)!;
		const follows = (token.length > 1 && token.startsWith("\\")) || isInvisible(cp) || /\p{M}/u.test(token);
		const last = runs.at(-1);
		const runFont = follows && last ? last.font : (rules.find((r) => r.chars.has(cp))?.to ?? (main.keep?.has(cp) ? font : main.to));
		if (last && last.font === runFont) last.text += token;
		else runs.push({ font: runFont, text: token });
	}
	return runs;
}

/**
 * Points the text a font cannot draw at a fallback font with \fn overrides,
 * and the text after it back at the font it had. Other text, styles and tags
 * stay as written. A piece of text between override blocks is switched as a
 * whole, so the letters and marks of a word are shaped in one font, except for
 * characters only the old font has, which stay in it.
 */
export function applyFontFallbacks(doc: string, fallbacks: readonly FontFallback[]): string {
	if (!fallbacks.length) return doc;
	const rules = fallbacks.map((f) => ({ ...f, from: normalizeFontName(f.from) }));
	const rulesOf = (piece: AssPiece) => {
		if (piece.kind !== "text" || piece.drawing) return [];
		const font = normalizeFontName(piece.font);
		const text = [...drawnText(piece.raw)];
		return rules.filter((r) => r.from === font && normalizeFontName(r.to) !== font && text.some((ch) => r.chars.has(ch.codePointAt(0)!)));
	};
	const lines = doc.split(/(\r?\n)/);
	let changed = false;
	for (const line of assDialogueLines(doc)) {
		if (!line.pieces.some((piece) => rulesOf(piece).length)) continue;
		// The font the player is drawing in at each point, as the rewritten line sets it.
		let current = "";
		let afterTags = false;
		const out: string[] = [];
		for (const piece of line.pieces) {
			if (piece.kind === "tags") {
				out.push(piece.raw);
				if (piece.setsFont) current = normalizeFontName(piece.font);
				afterTags = true;
				continue;
			}
			if (!current) current = normalizeFontName(piece.font);
			if (piece.drawing) {
				out.push(piece.raw);
				afterTags = false;
				continue;
			}
			for (const run of fontRuns(piece.raw, piece.font.trim(), rulesOf(piece))) {
				if (normalizeFontName(run.font) !== current) {
					if (afterTags) out[out.length - 1] = `${out.at(-1)!.slice(0, -1)}\\fn${run.font}}`;
					else out.push(`{\\fn${run.font}}`);
					current = normalizeFontName(run.font);
				}
				out.push(run.text);
				afterTags = false;
			}
		}
		lines[line.index * 2] = line.prefix + out.join("");
		changed = true;
	}
	return changed ? lines.join("") : doc;
}

/** One face of a family text can be drawn in instead, with the characters it draws. */
export interface FallbackFace {
	/** Normalized names it answers to. */
	names: string[];
	bold: boolean;
	italic: boolean;
	codepoints: Set<number>;
}

export interface FallbackFamily {
	family: string;
	faces: FallbackFace[];
}

/** The characters of the face libass would pick for a name, bold and italic: the face of that name closest in style. */
export function closestFaceCoverage(faces: readonly FallbackFace[], font: string, bold: boolean, italic: boolean): Set<number> | undefined {
	let best: FallbackFace | undefined;
	let bestScore = Infinity;
	for (const face of faces) {
		if (!face.names.includes(font)) continue;
		const score = Number(face.bold !== bold) + Number(face.italic !== italic);
		if (score < bestScore) [best, bestScore] = [face, score];
	}
	return best?.codepoints;
}

export interface ChosenFallback {
	gap: GlyphGap;
	family: FallbackFamily;
	rule: FontFallback;
}

/**
 * A family for each gap of `doc` that draws every character the gap lacks,
 * and leaves no other text of its lines undrawn. The families that draw the
 * most text of `doc` already are tried first, so the text goes to the font
 * the rest of the track reads in. Families tied on that keep their order.
 * Gaps no family can fill whole come back in `unfixed`.
 */
export function chooseFontFallbacks(
	doc: string,
	coverageOf: (font: string, bold: boolean, italic: boolean) => Set<number> | undefined,
	families: readonly FallbackFamily[],
): { chosen: ChosenFallback[]; unfixed: GlyphGap[] } {
	const gaps = findGlyphGaps(doc, coverageOf);
	if (!gaps.length) return { chosen: [], unfixed: [] };
	const usage = faceUsage([doc]);
	const drawn = (family: FallbackFamily) => Math.max(0, ...family.faces.flatMap((face) => face.names.map((name) => usage.get(name)?.codepoints.size ?? 0)));
	const ranked = families.map((family, i) => ({ family, i, drawn: drawn(family) })).sort((a, b) => b.drawn - a.drawn || a.i - b.i);
	const before = undrawnByLine(doc, coverageOf);
	const chosen: ChosenFallback[] = [];
	const unfixed: GlyphGap[] = [];
	for (const gap of gaps) {
		let pick: ChosenFallback | undefined;
		for (const { family } of ranked) {
			if (family.faces.some((face) => face.names.includes(gap.font))) continue;
			const all = new Set(family.faces.flatMap((face) => [...face.codepoints]));
			if (![...gap.missing].every((cp) => all.has(cp))) continue;
			const keep = new Set([...gap.needed].filter((cp) => !gap.missing.has(cp) && !all.has(cp)));
			const rule: FontFallback = { from: gap.name, to: family.family, chars: gap.missing, ...(keep.size ? { keep } : {}) };
			const after = (font: string, bold: boolean, italic: boolean) => closestFaceCoverage(family.faces, font, bold, italic) ?? coverageOf(font, bold, italic);
			let leaves = false;
			for (const [line, cps] of undrawnByLine(applyFontFallbacks(doc, [rule]), after))
				if ([...cps].some((cp) => gap.missing.has(cp) || !before.get(line)?.has(cp))) leaves = true;
			if (!leaves) {
				pick = { gap, family, rule };
				break;
			}
		}
		if (pick) chosen.push(pick);
		else unfixed.push(gap);
	}
	return { chosen, unfixed };
}
