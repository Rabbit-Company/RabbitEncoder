/** The font a style sets, with its bold and italic. */
export interface StyleFont {
	font: string;
	bold: boolean;
	italic: boolean;
}

/** One piece of a dialogue line's text: an override block or text between blocks. */
export type AssPiece =
	| { kind: "tags"; raw: string; setsFont: boolean; font: string }
	| { kind: "text"; raw: string; font: string; bold: boolean; italic: boolean; drawing: boolean };

export interface AssDialogueLine {
	/** Index of the line in `doc.split(/\r?\n/)`. */
	index: number;
	/** Everything before the text field, kept as written. */
	prefix: string;
	pieces: AssPiece[];
}

/** libass reads -1 and 1 as bold, 0 as regular and anything larger as a weight. */
export function isBoldValue(value: number): boolean {
	return value === -1 || value === 1 || value >= 600;
}

export function readAssStyles(lines: readonly string[]): Map<string, StyleFont> {
	const styles = new Map<string, StyleFont>();
	let section = "";
	let format: string[] = [];
	for (const raw of lines) {
		const line = raw.trim();
		if (line.startsWith("[") && line.endsWith("]")) {
			section = line.slice(1, -1).trim().toLowerCase();
			continue;
		}
		if (section !== "v4+ styles" && section !== "v4 styles") continue;
		const colon = line.indexOf(":");
		if (colon < 0) continue;
		const key = line.slice(0, colon).trim().toLowerCase();
		const values = line
			.slice(colon + 1)
			.split(",")
			.map((v) => v.trim());
		if (key === "format") format = values.map((v) => v.toLowerCase());
		else if (key === "style" && format.length) {
			const d: Record<string, string> = {};
			format.forEach((k, i) => (d[k] = values[i] ?? ""));
			styles.set(d.name ?? "", { font: d.fontname ?? "", bold: isBoldValue(Number(d.bold) || 0), italic: (Number(d.italic) || 0) !== 0 });
		}
	}
	return styles;
}

/**
 * Every Dialogue line of an ASS document cut into override blocks and text,
 * each piece of text with the font, bold and italic it is drawn in. Follows
 * style fonts and inline \fn, \b, \i, \p and \r overrides. The pieces of a
 * line joined give its text back exactly.
 */
export function assDialogueLines(doc: string): AssDialogueLine[] {
	const lines = doc.split(/\r?\n/);
	const styles = readAssStyles(lines);
	const out: AssDialogueLine[] = [];
	let section = "";
	let format: string[] = [];
	lines.forEach((raw, index) => {
		const line = raw.trim();
		if (line.startsWith("[") && line.endsWith("]")) {
			section = line.slice(1, -1).trim().toLowerCase();
			return;
		}
		if (section !== "events") return;
		const colon = raw.indexOf(":");
		if (colon < 0) return;
		const key = raw.slice(0, colon).trim().toLowerCase();
		if (key === "format") {
			format = raw
				.slice(colon + 1)
				.split(",")
				.map((v) => v.trim().toLowerCase());
			return;
		}
		if (key !== "dialogue" || !format.length) return;
		const textAt = format.indexOf("text");
		const styleAt = format.indexOf("style");
		if (textAt < 0) return;
		// The text is whatever follows the comma before it, commas and all.
		let start = colon + 1;
		for (let i = 0; i < textAt; i++) {
			const comma = raw.indexOf(",", start);
			if (comma < 0) return;
			start = comma + 1;
		}
		const fields = raw.slice(colon + 1, start).split(",");
		const styleName = (fields[styleAt] ?? "").trim().replace(/^\*/, "");
		const base = styles.get(styleName) ?? styles.get("Default");
		if (!base) return;

		let { font, bold, italic } = base;
		let drawing = false;
		const pieces: AssPiece[] = [];
		for (const m of raw.slice(start).matchAll(/\{([^}]*)\}|([^{]+)|(\{[^}]*$)/g)) {
			if (m[1] !== undefined) {
				let setsFont = false;
				for (const tag of m[1].split("\\").slice(1)) {
					const t = tag.trim();
					let v: RegExpMatchArray | null;
					if ((v = t.match(/^fn(.*)$/))) {
						font = v[1]!.trim() || base.font;
						setsFont = true;
					} else if ((v = t.match(/^b(\d*)$/))) bold = v[1] ? isBoldValue(Number(v[1])) : base.bold;
					else if ((v = t.match(/^i(\d*)$/))) italic = v[1] ? Number(v[1]) !== 0 : base.italic;
					else if ((v = t.match(/^p(\d+)$/))) drawing = Number(v[1]) > 0;
					else if ((v = t.match(/^r(.*)$/))) {
						({ font, bold, italic } = styles.get(v[1]!.trim()) ?? base);
						setsFont = true;
					}
				}
				pieces.push({ kind: "tags", raw: m[0], setsFont, font });
			} else {
				// An unclosed brace is kept as written but drawn as nothing here.
				pieces.push({ kind: "text", raw: m[0], font, bold, italic, drawing: drawing || m[3] !== undefined });
			}
		}
		out.push({ index, prefix: raw.slice(0, start), pieces });
	});
	return out;
}

/** The characters a piece of text draws: line breaks read as spaces and hard spaces as no-break spaces. */
export function drawnText(raw: string): string {
	return raw.replace(/\\[Nn]/g, " ").replace(/\\h/g, "\u00a0");
}
