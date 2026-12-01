import { statSync } from "fs";
import { run } from "../core/process";

/** The characters a font file draws, with the style of its first face. */
export interface FontCoverage {
	codepoints: Set<number>;
	bold: boolean;
	italic: boolean;
}

const cache = new Map<string, FontCoverage | null>();
const MAX_CACHED = 400;

/** Reads fontconfig's charset, such as "20-7e a0 e01-e3a", into code points. */
export function parseCharset(charset: string): Set<number> {
	const out = new Set<number>();
	for (const part of charset.trim().split(/\s+/)) {
		if (!part) continue;
		const [lo, hi] = part.split("-").map((n) => parseInt(n, 16));
		if (!Number.isFinite(lo)) continue;
		for (let cp = lo!; cp <= (Number.isFinite(hi) ? hi! : lo!); cp++) out.add(cp);
	}
	return out;
}

/**
 * What a font file can draw, read with fc-query. A variable font lists every
 * named instance with the same characters, so its first face stands for all.
 * `key` names the font's bytes when the path alone does not, as with fonts
 * extracted to a new folder for every check.
 */
export async function readFontCoverage(path: string, signal?: AbortSignal, key?: string): Promise<FontCoverage | null> {
	let id = key;
	if (!id) {
		try {
			const stat = statSync(path);
			id = `${path}\n${stat.size}\n${stat.mtimeMs}`;
		} catch {
			return null;
		}
	}
	if (cache.has(id)) return cache.get(id)!;
	const res = await run(["fc-query", "--index", "0", "--format", "%{weight}\t%{slant}\t%{charset}\n", path], { signal });
	let coverage: FontCoverage | null = null;
	if (res.code === 0) {
		const [weight, slant, charset] = (res.stdout.split("\n")[0] ?? "").split("\t");
		// fontconfig weighs regular at 80, semibold at 180 and bold at 200.
		const codepoints = parseCharset(charset ?? "");
		if (codepoints.size) coverage = { codepoints, bold: Number(weight) >= 150, italic: Number(slant) > 0 };
	}
	if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
	cache.set(id, coverage);
	return coverage;
}
