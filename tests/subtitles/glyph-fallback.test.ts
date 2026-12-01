import { describe, expect, it } from "bun:test";
import { applyFontFallbacks, findGlyphGaps, isInvisible, scriptLabel } from "../../src/subtitles/glyph-fallback";

const doc = (events: string[], newline = "\n") =>
	[
		"[Script Info]",
		"ScriptType: v4.00+",
		"",
		"[V4+ Styles]",
		"Format: Name, Fontname, Bold, Italic",
		"Style: Default,Noto Sans Thai,0,0",
		"Style: Sign,Noto Sans 2,-1,0",
		"",
		"[Events]",
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
		...events.map((e) => `Dialogue: 0,0:00:00.00,0:00:01.00,${e}`),
	].join(newline);

const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
const LATIN = new Set([...range(0x20, 0x7e), 0x25cf]);
const THAI = new Set([...range(0x20, 0x7e), ...range(0xe01, 0xe5b)]);
const coverage = (font: string) => (font === "noto sans 2" ? LATIN : font === "noto sans thai" ? THAI : undefined);
const cps = (text: string) => new Set([...text].map((ch) => ch.codePointAt(0)!));
const events = (text: string) => text.split("\n").filter((l) => l.startsWith("Dialogue:"));

describe("findGlyphGaps", () => {
	it("finds text drawn in a carried font that lacks its letters, by font and script", () => {
		const gaps = findGlyphGaps(
			doc(["Default,,0,0,0,,ตกหลุมรัก", "Sign,,0,0,0,,{\\pos(1,1)}ตอนที่ 1", "Sign,,0,0,0,,Katsute", "Sign,,0,0,0,,ยา●ซ่า", "Sign,,0,0,0,,{\\fnMissing}ไม่"]),
			coverage,
		);
		expect(gaps).toHaveLength(1);
		const [gap] = gaps;
		expect([gap!.font, gap!.name, gap!.script]).toEqual(["noto sans 2", "Noto Sans 2", "Thai"]);
		expect(gap!.missing).toEqual(cps("ตอนที่ยาซ่"));
		expect(gap!.needed).toEqual(cps("ตอนที่1ยา●ซ่"));
		expect(gap!.lines.size).toBe(2);
		expect(gap!.samples).toEqual(["ตอนที่ 1", "ยา●ซ่า"]);
	});

	it("leaves out drawings, spaces and joiners", () => {
		expect(findGlyphGaps(doc(["Sign,,0,0,0,,{\\p1}m 0 0 l 1 1{\\p0}a\\h​b️"]), coverage)).toEqual([]);
	});

	it("labels scripts for people", () => {
		expect(["ก", "a", "Ж", "ع", "漢", "か", "한", "●", "-"].map((ch) => scriptLabel(ch.codePointAt(0)!))).toEqual([
			"Thai",
			"Latin",
			"Cyrillic",
			"Arabic",
			"CJK",
			"CJK",
			"Korean",
			"Symbols",
			"Symbols",
		]);
		expect([" ", "‍", "️", "a"].map((ch) => isInvisible(ch.codePointAt(0)!))).toEqual([true, true, true, false]);
	});
});

describe("applyFontFallbacks", () => {
	const thai = [{ from: "Noto Sans 2", to: "Noto Sans Thai", chars: cps("ตอนที่ยาซ่ไม"), keep: cps("●") }];

	it("adds the fallback to the override block before the text", () => {
		const out = applyFontFallbacks(doc(["Sign,,0,0,0,,{\\an5\\pos(960,348)}ตอนที่ 1"]), thai);
		expect(events(out)).toEqual(["Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,{\\an5\\pos(960,348)\\fnNoto Sans Thai}ตอนที่ 1"]);
	});

	it("keeps characters only the old font has in it, and marks with their letters", () => {
		const out = applyFontFallbacks(doc(["Sign,,0,0,0,,ยา●ซ่า"]), thai);
		expect(events(out)).toEqual(["Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,{\\fnNoto Sans Thai}ยา{\\fnNoto Sans 2}●{\\fnNoto Sans Thai}ซ่า"]);
	});

	it("sends missing characters of another script to their own fallback", () => {
		const both = [...thai, { from: "Noto Sans 2", to: "Symbols Font", chars: cps("★"), keep: new Set<number>() }];
		const out = applyFontFallbacks(doc(["Sign,,0,0,0,,ยา★ซ่า"]), both);
		expect(events(out)).toEqual(["Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,{\\fnNoto Sans Thai}ยา{\\fnSymbols Font}★{\\fnNoto Sans Thai}ซ่า"]);
	});

	it("points the text after the fallback back at its font", () => {
		const out = applyFontFallbacks(doc(["Sign,,0,0,0,,ไม่{\\c&HFF&}Katsute{\\fnOther}x{\\fnNoto Sans 2}ตอน\\Nok"]), thai);
		expect(events(out)).toEqual([
			"Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,{\\fnNoto Sans Thai}ไม่{\\c&HFF&\\fnNoto Sans 2}Katsute{\\fnOther}x{\\fnNoto Sans 2\\fnNoto Sans Thai}ตอน\\Nok",
		]);
	});

	it("leaves lines, drawings and line endings it does not need alone", () => {
		const input = doc(["Sign,,0,0,0,,Katsute", "Default,,0,0,0,,ตอน", "Sign,,0,0,0,,{\\p1}m 0 0{\\p0}ตอน"], "\r\n");
		const out = applyFontFallbacks(input, thai);
		expect(out.split("\r\n").filter((l) => l.startsWith("Dialogue:"))).toEqual([
			"Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,Katsute",
			"Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ตอน",
			"Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,{\\p1}m 0 0{\\p0\\fnNoto Sans Thai}ตอน",
		]);
		expect(out.includes("\r\n") && !/[^\r]\n/.test(out)).toBe(true);
		expect(applyFontFallbacks(doc(["Sign,,0,0,0,,Katsute"]), thai)).toBe(doc(["Sign,,0,0,0,,Katsute"]));
	});
});
