import { normalizeFontName } from "./ass-classifier";
import { assDialogueLines, drawnText } from "./ass-runs";

export type FaceStyle = "regular" | "bold" | "italic" | "bold italic";

export interface FaceUsage {
	/** The styles text of the family is drawn in. */
	styles: Set<FaceStyle>;
	/** The code points drawn in the family, in any style. */
	codepoints: Set<number>;
}

export function faceStyle(bold: boolean, italic: boolean): FaceStyle {
	return bold && italic ? "bold italic" : bold ? "bold" : italic ? "italic" : "regular";
}

/**
 * Which faces the ASS documents draw text in, by family: the bold and italic
 * styles each family needs and the characters it draws. Follows style fonts,
 * inline \fn, \b, \i and \r overrides, and leaves drawings out. This is what a
 * family needs attached for every line to show in a real face, not a faked one.
 */
export function faceUsage(texts: readonly string[]): Map<string, FaceUsage> {
	const usage = new Map<string, FaceUsage>();
	const use = (font: string, bold: boolean, italic: boolean, text: string) => {
		const family = normalizeFontName(font);
		if (!family) return;
		let drawn = false;
		const codepoints: number[] = [];
		for (const ch of text) {
			const cp = ch.codePointAt(0)!;
			if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
			codepoints.push(cp);
			if (!/\s/u.test(ch)) drawn = true;
		}
		if (!drawn) return;
		let entry = usage.get(family);
		if (!entry) usage.set(family, (entry = { styles: new Set(), codepoints: new Set() }));
		entry.styles.add(faceStyle(bold, italic));
		for (const cp of codepoints) entry.codepoints.add(cp);
	};

	for (const doc of texts)
		for (const line of assDialogueLines(doc))
			for (const piece of line.pieces) if (piece.kind === "text" && !piece.drawing) use(piece.font, piece.bold, piece.italic, drawnText(piece.raw));
	return usage;
}
