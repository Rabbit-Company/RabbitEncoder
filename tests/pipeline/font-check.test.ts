import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDefaultJobSettings } from "../../src/core/config";
import { run } from "../../src/core/process";
import type { AppConfig, FontCheckFile, FontCheckFileFont, FontCheckFileGap, Job, RepairAuditTrack } from "../../src/core/types";
import {
	buildFontCheckPlans,
	checkFolderFonts,
	closestFamily,
	fileFonts,
	fileGaps,
	fontKind,
	RESTORE,
	unusedFamilies,
	summarizeFontCheck,
	usageByName,
	type CarriedFace,
	type FontDetail,
	type FontPreviews,
	type FontCheckUpload,
} from "../../src/pipeline/font-check";
import type { GlyphGap } from "../../src/subtitles/glyph-fallback";
import { applyFontFix, buildRepairMkvpropeditArgs, identifyMatroska, isMetadataOnlyRepair, runRepairJob } from "../../src/pipeline/repair";

const sub = (id: number, language = "ru"): RepairAuditTrack => ({
	id,
	type: "subtitles",
	codec: "SubStationAlpha",
	language,
	title: "Full Subtitles",
	isDefault: false,
	isForced: false,
	isEnabled: true,
	isHearingImpaired: false,
	isVisualImpaired: false,
	isTextDescriptions: false,
	isOriginal: false,
	isCommentary: false,
	compression: "none",
});

const file = (name: string, missing: string[], families: string[]): FontCheckFile => ({
	path: `/show/${name}`,
	fileName: name,
	families,
	missing,
	tracks: [sub(2)],
});

describe("font check plans", () => {
	const spellings = new Map([
		["calligrapher", "Calligrapher"],
		["thesans ot 7b", "TheSans OT 7B"],
		["arial", "Arial"],
	]);
	const result = summarizeFontCheck(
		"/show",
		[
			file("E01.mkv", ["arial", "calligrapher", "thesans ot 7b"], ["Noto Sans"]),
			file("E02.mkv", ["calligrapher"], []),
			file("E03.mkv", [], ["Noto Sans"]),
			{ ...file("E04.mkv", [], []), error: "Could not read its subtitles" },
		],
		spellings,
	);

	test("counts each missing font and the families the videos carry", () => {
		expect(result.missing).toEqual([
			{ key: "calligrapher", name: "Calligrapher", files: 2, closest: "Noto Sans" },
			{ key: "arial", name: "Arial", files: 1, windows: true, closest: "Noto Sans" },
			{ key: "thesans ot 7b", name: "TheSans OT 7B", files: 1, closest: "Noto Sans" },
		]);
		expect(result.families).toEqual([{ family: "Noto Sans", files: 2 }]);
	});

	test("maps to a carried family, attaches uploads, and reports videos a mapping cannot reach", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-plan-"));
		try {
			const fontPath = join(root, "TheSans OT 7B.ttf");
			writeFileSync(fontPath, "font");
			const upload: FontCheckUpload = {
				key: "thesans ot 7b",
				path: fontPath,
				fileName: "TheSans OT 7B.ttf",
				family: "TheSans OT 7B",
				names: ["thesans ot 7b"],
			};
			const { plans, unreachable } = buildFontCheckPlans(
				result,
				{ maps: [{ key: "calligrapher", to: "noto sans" }], replaceTarget: true },
				[upload],
				join(root, "work"),
			);
			expect(plans.map((p) => p.targetPath)).toEqual(["/show/E01.mkv"]);
			expect(plans[0]!.fontFix!.maps).toEqual([{ from: "Calligrapher", to: "Noto Sans" }]);
			expect(plans[0]!.fontFix!.attachments.map((a) => a.fileName)).toEqual(["TheSans OT 7B.ttf"]);
			expect(existsSync(plans[0]!.fontFix!.attachments[0]!.file)).toBe(true);
			expect(plans[0]!.tracks).toMatchObject([{ source: "target", trackId: 2, mode: "copy", compression: "preserve", title: "Full Subtitles" }]);
			expect(unreachable).toEqual([{ fileName: "E02.mkv", font: "Calligrapher", to: "noto sans" }]);

			// Mapped to the upload, a video that lacks the upload's font gets it attached as well.
			const toUpload = buildFontCheckPlans(
				result,
				{ maps: [{ key: "calligrapher", to: "TheSans OT 7B" }], replaceTarget: false },
				[upload],
				join(root, "work"),
			);
			expect(toUpload.plans.map((p) => [p.targetPath, p.fontFix!.maps, p.fontFix!.attachments.map((a) => a.fileName)])).toEqual([
				["/show/E01.mkv", [{ from: "Calligrapher", to: "TheSans OT 7B" }], ["TheSans OT 7B.ttf"]],
				["/show/E02.mkv", [{ from: "Calligrapher", to: "TheSans OT 7B" }], ["TheSans OT 7B.ttf"]],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("attaches a library font named like the missing one, and a mapped library family where a video lacks it", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-library-"));
		try {
			const regular = join(root, "Calligrapher.ttf");
			const bold = join(root, "Calligrapher Bold.ttf");
			const arial = join(root, "Arial.ttf");
			for (const path of [regular, bold, arial]) writeFileSync(path, "font");
			const library = [
				{ path: regular, fileName: "Calligrapher.ttf", family: "Calligrapher", names: ["calligrapher"] },
				{ path: bold, fileName: "Calligrapher Bold.ttf", family: "Calligrapher", names: ["calligrapher", "calligrapher bold"] },
				{ path: arial, fileName: "Arial.ttf", family: "Arial", names: ["arial"] },
			];
			const attached = buildFontCheckPlans(
				result,
				{ maps: [], library: [{ key: "calligrapher", family: "Calligrapher" }], replaceTarget: true },
				[],
				join(root, "work"),
				library,
			);
			expect(attached.plans.map((p) => [p.targetPath, p.fontFix!.maps, p.fontFix!.attachments.map((a) => a.fileName)])).toEqual([
				["/show/E01.mkv", [], ["Calligrapher.ttf", "Calligrapher Bold.ttf"]],
				["/show/E02.mkv", [], ["Calligrapher.ttf", "Calligrapher Bold.ttf"]],
			]);

			// Pointed at a family only some videos carry, the others get the library copy.
			const mapped = buildFontCheckPlans(result, { maps: [{ key: "calligrapher", to: "Noto Sans" }], replaceTarget: true }, [], join(root, "work"), [
				{ path: arial, fileName: "Noto Sans.ttf", family: "Noto Sans", names: ["noto sans"] },
			]);
			expect(mapped.unreachable).toEqual([]);
			expect(mapped.plans.map((p) => [p.targetPath, p.fontFix!.maps, p.fontFix!.attachments.map((a) => a.fileName)])).toEqual([
				["/show/E01.mkv", [{ from: "Calligrapher", to: "Noto Sans" }], []],
				["/show/E02.mkv", [{ from: "Calligrapher", to: "Noto Sans" }], ["Noto Sans.ttf"]],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an upload alone is attached in place and leaves unchanged subtitles alone", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-edit-"));
		try {
			const fontPath = join(root, "Arial.ttf");
			writeFileSync(fontPath, "font");
			const upload: FontCheckUpload = { key: "arial", path: fontPath, fileName: "Arial.ttf", family: "Arial", names: ["arial"] };
			const plan = buildFontCheckPlans(result, { maps: [], replaceTarget: true }, [upload], join(root, "work")).plans[0]!;
			const target = {
				tracks: [
					{ id: 0, type: "video", codec: "AV1", properties: {} },
					{
						id: 2,
						type: "subtitles",
						codec: "SubStationAlpha",
						properties: { codec_id: "S_TEXT/ASS", language: "rus", language_ietf: "ru", track_name: "Full Subtitles" },
					},
				],
			};
			expect(isMetadataOnlyRepair(plan, target)).toBe(true);
			const args = buildRepairMkvpropeditArgs("/tmp/staged.mkv", plan, target);
			expect(args).not.toContain("--edit");
			expect(args.slice(2)).toEqual([
				"--attachment-name",
				"Arial.ttf",
				"--attachment-mime-type",
				"font/ttf",
				"--add-attachment",
				plan.fontFix!.attachments[0]!.file,
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("fonts that lack characters", () => {
	const cps = (text: string) => new Set([...text].map((ch) => ch.codePointAt(0)!));
	const face = (family: string, now: string, full = now): CarriedFace => ({
		family,
		names: [family.toLowerCase()],
		bold: false,
		italic: false,
		codepoints: cps(now),
		full: cps(full),
	});
	const gap = (missing: string, others: string, lines: number[]): GlyphGap => ({
		font: "noto sans 2",
		name: "Noto Sans 2",
		script: "Thai",
		missing: cps(missing),
		needed: cps(others + missing),
		lines: new Set(lines),
		samples: ["ยา●ซ่า"],
	});

	test("gives a font Rabbit cut down its characters back when its full copy has them", () => {
		const { gaps } = fileGaps(new Map([[2, [gap("ยา", "●", [1])]]]), [face("Noto Sans 2", "●", "●ยา")]);
		expect(gaps[0]).toMatchObject({ has: "●", restorable: true, fits: [] });
		const bold = { ...face("Noto Sans 2", "●ยา"), names: ["noto sans 2"], bold: true };
		expect(fileGaps(new Map([[2, [gap("ยา", "", [1])]]]), [face("Noto Sans 2", "●"), bold]).gaps[0]!.restorable).toBeUndefined();
		const result = summarizeFontCheck("/show", [{ ...file("E01.mkv", [], ["Noto Sans 2"]), gaps }], new Map());
		expect(result.gaps![0]!.restorable).toBe(1);
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-restore-"));
		try {
			const { plans } = buildFontCheckPlans(result, { maps: [], fallbacks: [{ key: gaps[0]!.key, to: RESTORE }], replaceTarget: true }, [], join(root, "work"));
			expect(plans.map((p) => [p.fonts, p.fontFix])).toEqual([[{ rebuild: true, subset: true }, undefined]]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("finds the carried families that draw the missing letters, judging a face Rabbit makes by its source", () => {
		const { gaps, details } = fileGaps(new Map([[14, [gap("ยาซ่", "●", [3, 4])]]]), [
			face("Noto Sans 2", "abc●"),
			face("Noto Sans Thai", "ก", "ยาซ่abc"),
			face("Arial", "abc"),
		]);
		expect(gaps).toEqual([
			{ key: "noto sans 2\nThai", tracks: [14], lines: 2, trackLines: [2], missing: "ซยา่", has: "●", fits: [{ family: "Noto Sans Thai", keep: "●" }] },
		]);
		expect(details.get("noto sans 2\nThai")).toEqual({ font: "Noto Sans 2", script: "Thai", samples: ["ยา●ซ่า"] });
	});

	test("tries each font on the lines, and reports what it would still leave undrawn", () => {
		const ass = [
			"[V4+ Styles]",
			"Format: Name, Fontname, Bold, Italic",
			"Style: Sign,Noto Sans 2,0,0",
			"[Events]",
			"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
			"Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,ยา 1",
			"Dialogue: 0,0:00:01.00,0:00:02.00,Sign,,0,0,0,,{\\b1}ยา",
		].join("\n");
		const sign = face("Noto Sans 2", " 1");
		const thai = face("Thai Sans", " ยา1");
		// Its bold face lacks า, which the bold line would then lose.
		const halfBold = { ...face("Half Thai", " ยา1"), names: ["half thai"] };
		const halfBoldBold = { ...face("Half Thai", " ย1"), names: ["half thai"], bold: true };
		const library = [{ family: "Library Thai", faces: [face("Library Thai", " ยา")], library: { size: 10, keys: ["th"] } }];
		const { gaps } = fileGaps(new Map([[2, [gap("ยา", "1", [5, 6])]]]), [sign, thai, halfBold, halfBoldBold], new Map([[2, ass]]), library);
		expect(gaps[0]!.fits).toEqual([
			{ family: "Thai Sans", keep: "" },
			{ family: "Half Thai", keep: "", left: "า" },
			{ family: "Library Thai", keep: "1", library: true },
		]);

		const result = summarizeFontCheck("/show", [{ ...file("E01.mkv", [], ["Noto Sans 2"]), tracks: [sub(2, "th")], gaps }], new Map(), new Map(), library);
		expect(result.gaps![0]!.fallbacks).toEqual([
			{ family: "Thai Sans", files: 1 },
			{ family: "Library Thai", files: 1, keep: "1", library: { size: 10 } },
			{ family: "Half Thai", files: 1, left: "า" },
		]);
	});

	const withGaps = (name: string, fits: FontCheckFileGap["fits"], families: string[]): FontCheckFile => ({
		...file(name, [], families),
		tracks: [sub(14, "th")],
		gaps: [{ key: "noto sans 2\nThai", tracks: [14], lines: 3, missing: "ยา", has: "●", fits }],
	});
	const result = summarizeFontCheck(
		"/show",
		[
			withGaps("E01.mkv", [{ family: "Noto Sans Thai", keep: "" }], ["Noto Sans 2", "Noto Sans Thai"]),
			withGaps("E02.mkv", [{ family: "Noto Sans Thai", keep: "●", library: true }], ["Noto Sans 2"]),
			withGaps("E03.mkv", [], ["Noto Sans 2", "Noto Sans Thai"]),
		],
		new Map(),
		new Map([["noto sans 2\nThai", { font: "Noto Sans 2", script: "Thai", samples: ["ยา"] }]]),
		[{ family: "Noto Sans Thai", faces: [], library: { size: 100, keys: ["th"] } }],
	);

	test("sums each gap over the folder", () => {
		expect(result.gaps).toEqual([
			{
				key: "noto sans 2\nThai",
				font: "Noto Sans 2",
				script: "Thai",
				samples: ["ยา"],
				missing: "ยา",
				files: 3,
				lines: 9,
				languages: ["th"],
				fallbacks: [
					{ family: "Noto Sans Thai", files: 1 },
					{ family: "Noto Sans Thai", files: 1, keep: "●", library: { size: 100 } },
				],
			},
		]);
	});

	test("draws the text in a carried family, attaches the library one where a video lacks it, and skips a video with a family of that name that cannot", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-gaps-"));
		try {
			const thai = join(root, "th.ttf");
			writeFileSync(thai, "font");
			const { plans, unreachable } = buildFontCheckPlans(
				result,
				{ maps: [], fallbacks: [{ key: "noto sans 2\nThai", to: "Noto Sans Thai" }], replaceTarget: true },
				[],
				join(root, "work"),
				[{ path: thai, fileName: "th.ttf", family: "Noto Sans Thai", names: ["noto sans thai"] }],
			);
			expect(plans.map((p) => [p.targetPath, p.fontFix!.fallbacks, p.fontFix!.attachments.map((a) => a.fileName)])).toEqual([
				["/show/E01.mkv", [{ from: "Noto Sans 2", to: "Noto Sans Thai", chars: "ยา", keep: "" }], []],
				["/show/E02.mkv", [{ from: "Noto Sans 2", to: "Noto Sans Thai", chars: "ยา", keep: "●" }], ["th.ttf"]],
			]);
			expect(plans[0]!.tracks).toMatchObject([{ source: "target", trackId: 14, mode: "copy" }]);
			expect(unreachable).toEqual([{ fileName: "E03.mkv", font: "Noto Sans 2", to: "Noto Sans Thai" }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("fonts no subtitle uses", () => {
	const ass = (events: string[]) =>
		[
			"[V4+ Styles]",
			"Format: Name, Fontname, Bold, Italic",
			"Style: Default,Gandhi Sans,0,0",
			"Style: Unused,Calligrapher,0,0",
			"[Events]",
			"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
			...events.map((e) => `Dialogue: 0,0:00:00.00,0:00:01.00,${e}`),
		].join("\n");

	test("finds whole families no line draws text in", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-unused-"));
		try {
			const font = (id: number, fileName: string, family: string, names: string[]) => {
				const path = join(root, fileName);
				writeFileSync(path, "x".repeat(id * 10));
				return { id, fileName, family, names, path };
			};
			const fonts = [
				font(1, "gandhi.ttf", "Gandhi Sans", ["gandhi sans", "gandhi sans regular"]),
				font(2, "gandhi-bold.ttf", "Gandhi Sans", ["gandhi sans", "gandhi sans bold"]),
				font(3, "calli.ttf", "Calligrapher", ["calligrapher"]),
				font(4, "arial.ttf", "Arial", ["arial"]),
				font(5, "arial-bold.ttf", "Arial", ["arial", "arial bold"]),
				font(6, "comic.ttf", "Comic Sans MS", ["comic sans ms"]),
			];
			// The Unused style is only named by a comment and an empty line, and Comic Sans only by a drawing.
			const text = `${ass(["Default,,0,0,0,,Hello {\\fnArial}there", "Unused,,0,0,0,,", "Default,,0,0,0,,{\\fnComic Sans MS\\p1}m 0 0 l 1 1"])}\nComment: 0,0:00:00.00,0:00:01.00,Unused,,0,0,0,,hidden`;
			expect(unusedFamilies(fonts, [text])).toEqual([
				{ key: "calligrapher", family: "Calligrapher", attachments: [{ id: 3, fileName: "calli.ttf" }], size: 30 },
				{ key: "comic sans ms", family: "Comic Sans MS", attachments: [{ id: 6, fileName: "comic.ttf" }], size: 60 },
			]);
			// With no subtitles at all, nothing is used.
			expect(unusedFamilies(fonts, []).map((f) => [f.key, f.attachments.length, f.size])).toEqual([
				["gandhi sans", 2, 30],
				["calligrapher", 1, 30],
				["arial", 2, 90],
				["comic sans ms", 1, 60],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("removes a chosen family from every video that carries it unused, except where another fix points text at it", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-remove-"));
		try {
			const unused = (key: string, family: string, id: number) => ({ key, family, attachments: [{ id, fileName: `${key}.ttf` }], size: 100 });
			const result = summarizeFontCheck(
				"/show",
				[
					{ ...file("E01.mkv", [], ["Arial", "Comic Sans MS"]), unused: [unused("arial", "Arial", 3), unused("comic sans ms", "Comic Sans MS", 4)] },
					{ ...file("E02.mkv", ["calligrapher"], ["Arial"]), unused: [unused("arial", "Arial", 1)] },
					file("E03.mkv", [], ["Arial"]),
				],
				new Map([["calligrapher", "Calligrapher"]]),
			);
			expect(result.unused).toEqual([
				{ key: "arial", family: "Arial", files: 2, size: 200 },
				{ key: "comic sans ms", family: "Comic Sans MS", files: 1, size: 100 },
			]);
			const { plans } = buildFontCheckPlans(
				result,
				{ maps: [{ key: "calligrapher", to: "Arial" }], remove: ["arial", "comic sans ms"], replaceTarget: true },
				[],
				join(root, "work"),
			);
			expect(plans.map((p) => [p.targetPath, p.fontFix!.remove, p.fontFix!.maps])).toEqual([
				[
					"/show/E01.mkv",
					[
						{ id: 3, fileName: "arial.ttf" },
						{ id: 4, fileName: "comic sans ms.ttf" },
					],
					[],
				],
				["/show/E02.mkv", undefined, [{ from: "Calligrapher", to: "Arial" }]],
			]);
			const target = {
				tracks: [
					{ id: 0, type: "video", codec: "AV1", properties: {} },
					{
						id: 2,
						type: "subtitles",
						codec: "SubStationAlpha",
						properties: { codec_id: "S_TEXT/ASS", language: "rus", language_ietf: "ru", track_name: "Full Subtitles" },
					},
				],
			};
			expect(isMetadataOnlyRepair(plans[0]!, target)).toBe(true);
			expect(buildRepairMkvpropeditArgs("/tmp/staged.mkv", plans[0]!, target).slice(2)).toEqual(["--delete-attachment", "3", "--delete-attachment", "4"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

const LIBERATION = "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Regular.ttf";
const LIBERATION_MONO = "/usr/share/fonts/liberation-mono-fonts/LiberationMono-Regular.ttf";
const hasTools =
	["ffmpeg", "mkvmerge", "mkvextract", "mkvpropedit", "fc-scan"].every((tool) => Bun.which(tool)) && existsSync(LIBERATION) && existsSync(LIBERATION_MONO);

(hasTools ? test : test.skip)(
	"finds the fonts a folder lacks and fixes them by mapping and by attaching",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-"));
		const command = async (args: string[]) => {
			const result = await run(args, { cwd: root });
			if (result.code !== 0 && !(args[0] === "mkvmerge" && result.code === 1)) throw new Error(result.stderr || result.stdout);
		};
		try {
			const folder = join(root, "Season 01");
			mkdirSync(folder);
			await command([
				"ffmpeg",
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"color=black:s=320x180:r=10:d=2",
				"-f",
				"lavfi",
				"-i",
				"sine=d=2",
				"-c:v",
				"libx264",
				"-preset",
				"ultrafast",
				"-c:a",
				"aac",
				"plain.mkv",
			]);
			const ass = (sign: string) => `[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,204
Style: Sign,${sign},20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,204
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,Привет {\\fn${sign}}мир
Dialogue: 0,0:00:01.00,0:00:01.50,Sign,,0,0,0,,Знак
`;
			writeFileSync(join(root, "e01.ass"), ass("Calligrapher"));
			writeFileSync(join(root, "e02.ass"), ass("Liberation Mono"));
			for (const ep of ["01", "02"])
				await command([
					"mkvmerge",
					"-q",
					"-o",
					join(folder, `Show - S01E${ep}.mkv`),
					"plain.mkv",
					"--language",
					"0:rus",
					"--track-name",
					"0:Full Subtitles",
					`e${ep}.ass`,
					"--attachment-mime-type",
					"font/ttf",
					"--attach-file",
					LIBERATION,
				]);

			const progress: number[] = [];
			const result = await checkFolderFonts(folder, [join(folder, "Show - S01E01.mkv"), join(folder, "Show - S01E02.mkv")], join(root, "scan"), (done) =>
				progress.push(done),
			);
			expect(progress.at(-1)).toBe(2);
			expect(result.files.map((f) => [f.fileName, f.missing, f.families])).toEqual([
				["Show - S01E01.mkv", ["calligrapher"], ["Liberation Sans"]],
				["Show - S01E02.mkv", ["liberation mono"], ["Liberation Sans"]],
			]);
			expect(result.missing.map((m) => [m.name, m.files])).toEqual([
				["Calligrapher", 1],
				["Liberation Mono", 1],
			]);

			const upload: FontCheckUpload = {
				key: "liberation mono",
				path: LIBERATION_MONO,
				fileName: "LiberationMono-Regular.ttf",
				family: "Liberation Mono",
				names: ["liberation mono"],
			};
			const { plans } = buildFontCheckPlans(
				result,
				{ maps: [{ key: "calligrapher", to: "Liberation Sans" }], replaceTarget: true },
				[upload],
				join(root, "work"),
			);
			expect(plans).toHaveLength(2);
			const config = { tempDir: join(root, "tmp") } as AppConfig;
			mkdirSync(config.tempDir, { recursive: true });
			for (const [index, plan] of plans.entries()) {
				const job = {
					id: `fix${index}`,
					kind: "repair",
					filename: "x",
					inputPath: plan.targetPath,
					relativePath: "",
					status: "queued",
					progress: 0,
					queueOrder: 1,
					currentStage: "",
					steps: [],
					settings: getDefaultJobSettings(),
					replaceSource: false,
					repairPlan: plan,
				} as Job;
				await runRepairJob(job, config, (partial) => Object.assign(job, partial));
				expect(job.error).toBeUndefined();
				expect(job.status).toBe("done");
				expect(job.steps.at(-1)?.detail).toBe("Target replaced after verification");
				expect(existsSync(plan.fontFix!.workDir)).toBe(false);
			}

			const mapped = await identifyMatroska(plans[0]!.targetPath);
			expect((mapped.attachments ?? []).map((a) => a.file_name)).toEqual(["LiberationSans-Regular.ttf"]);
			await command(["mkvextract", plans[0]!.targetPath, "tracks", `2:${join(root, "out1.ass")}`]);
			const text = readFileSync(join(root, "out1.ass"), "utf-8");
			expect(text).toContain("Style: Sign,Liberation Sans,");
			expect(text).toContain("{\\fnLiberation Sans}мир");
			expect(text).not.toContain("Calligrapher");
			const subtitle = mapped.tracks!.find((t) => t.type === "subtitles")!.properties;
			expect([subtitle.language_ietf, subtitle.track_name]).toEqual(["ru", "Full Subtitles"]);

			const attached = await identifyMatroska(plans[1]!.targetPath);
			expect((attached.attachments ?? []).map((a) => a.file_name).sort()).toEqual(["LiberationMono-Regular.ttf", "LiberationSans-Regular.ttf"]);

			const again = await checkFolderFonts(
				folder,
				plans.map((p) => p.targetPath),
				join(root, "scan2"),
				() => {},
			);
			expect(again.missing).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	90_000,
);

(hasTools ? test : test.skip)(
	"removes fonts no subtitle uses in place, from videos with and without subtitles",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-unused-e2e-"));
		const command = async (args: string[]) => {
			const result = await run(args, { cwd: root });
			if (result.code !== 0 && !(args[0] === "mkvmerge" && result.code === 1)) throw new Error(result.stderr || result.stdout);
		};
		try {
			const folder = join(root, "Season 01");
			mkdirSync(folder);
			await command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=10:d=2", "-c:v", "libx264", "-preset", "ultrafast", "plain.mkv"]);
			writeFileSync(
				join(root, "e01.ass"),
				`[Script Info]
ScriptType: v4.00+
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,Hello
`,
			);
			const fonts = ["--attachment-mime-type", "font/ttf", "--attach-file", LIBERATION, "--attachment-mime-type", "font/ttf", "--attach-file", LIBERATION_MONO];
			await command(["mkvmerge", "-q", "-o", join(folder, "Show - S01E01.mkv"), "plain.mkv", "--language", "0:eng", "e01.ass", ...fonts]);
			await command(["mkvmerge", "-q", "-o", join(folder, "Show - S01E02.mkv"), "plain.mkv", ...fonts]);
			const paths = ["Show - S01E01.mkv", "Show - S01E02.mkv"].map((name) => join(folder, name));

			const result = await checkFolderFonts(folder, paths, join(root, "scan"), () => {});
			expect(result.files.map((f) => [f.fileName, (f.unused ?? []).map((u) => u.family)])).toEqual([
				["Show - S01E01.mkv", ["Liberation Mono"]],
				["Show - S01E02.mkv", ["Liberation Sans", "Liberation Mono"]],
			]);
			// Two copies of Liberation Mono take more space than one of Liberation Sans.
			expect(result.unused!.map((u) => [u.family, u.files])).toEqual([
				["Liberation Mono", 2],
				["Liberation Sans", 1],
			]);

			const { plans } = buildFontCheckPlans(result, { maps: [], remove: ["liberation mono"], replaceTarget: true }, [], join(root, "work"));
			expect(plans).toHaveLength(2);
			const config = { tempDir: join(root, "tmp") } as AppConfig;
			mkdirSync(config.tempDir, { recursive: true });
			for (const [index, plan] of plans.entries()) {
				const job = {
					id: `remove${index}`,
					kind: "repair",
					filename: "x",
					inputPath: plan.targetPath,
					relativePath: "",
					status: "queued",
					progress: 0,
					queueOrder: 1,
					currentStage: "",
					steps: [],
					settings: getDefaultJobSettings(),
					replaceSource: false,
					repairPlan: plan,
				} as Job;
				await runRepairJob(job, config, (partial) => Object.assign(job, partial));
				expect(job.error).toBeUndefined();
				expect(job.status).toBe("done");
			}
			for (const path of paths) expect(((await identifyMatroska(path)).attachments ?? []).map((a) => a.file_name)).toEqual(["LiberationSans-Regular.ttf"]);
			const again = await checkFolderFonts(folder, paths, join(root, "scan2"), () => {});
			expect(again.unused!.map((u) => [u.family, u.files])).toEqual([["Liberation Sans", 1]]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	90_000,
);

(hasTools ? test : test.skip)(
	"moves the lines of one language off a font two languages share, and keeps the font for the other",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-replace-e2e-"));
		const command = async (args: string[]) => {
			const result = await run(args, { cwd: root });
			if (result.code !== 0 && !(args[0] === "mkvmerge" && result.code === 1)) throw new Error(result.stderr || result.stdout);
		};
		const ass = (style: string, text: string) => `[Script Info]
ScriptType: v4.00+
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1
Style: Sign,${style},20,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,0,8,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:01.50,Default,,0,0,0,,Hello
Dialogue: 0,0:00:00.50,0:00:01.50,Sign,,0,0,0,,${text}
`;
		try {
			const folder = join(root, "Season 01");
			mkdirSync(folder);
			await command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=10:d=2", "-c:v", "libx264", "-preset", "ultrafast", "plain.mkv"]);
			writeFileSync(join(root, "en.ass"), ass("Liberation Mono", "Sign"));
			writeFileSync(join(root, "tr.ass"), ass("Liberation Mono", "{\\pos(10,10)}Şehir"));
			const path = join(folder, "Show - S01E01.mkv");
			await command([
				"mkvmerge",
				"-q",
				"-o",
				path,
				"plain.mkv",
				"--language",
				"0:eng",
				"en.ass",
				"--language",
				"0:tur",
				"tr.ass",
				"--attachment-mime-type",
				"font/ttf",
				"--attach-file",
				LIBERATION,
				"--attachment-mime-type",
				"font/ttf",
				"--attach-file",
				LIBERATION_MONO,
			]);
			const previews: FontPreviews = { dir: join(root, "previews"), files: new Map() };
			mkdirSync(previews.dir);
			const result = await checkFolderFonts(folder, [path], join(root, "scan"), () => {}, undefined, undefined, previews);
			const mono = result.fonts!.find((f) => f.family === "Liberation Mono")!;
			expect(mono.languages.map((l) => [l.language, l.files, l.lines, l.samples])).toEqual([
				["en", 1, 1, ["Sign"]],
				["tr", 1, 1, ["Şehir"]],
			]);
			expect(mono.languages[1]!.replacements.map((r) => r.family)).toContain("Liberation Sans");
			expect(existsSync(previews.files.get(mono.preview!)!)).toBe(true);

			const { plans } = buildFontCheckPlans(
				result,
				{ maps: [], replace: [{ key: "liberation mono", language: "tr", to: "Liberation Sans" }], replaceTarget: true },
				[],
				join(root, "work"),
			);
			expect(plans).toHaveLength(1);
			const config = { tempDir: join(root, "tmp") } as AppConfig;
			mkdirSync(config.tempDir, { recursive: true });
			const job = {
				id: "replace",
				kind: "repair",
				filename: "x",
				inputPath: path,
				relativePath: "",
				status: "queued",
				progress: 0,
				queueOrder: 1,
				currentStage: "",
				steps: [],
				settings: getDefaultJobSettings(),
				replaceSource: false,
				repairPlan: plans[0]!,
			} as Job;
			await runRepairJob(job, config, (partial) => Object.assign(job, partial));
			expect(job.error).toBeUndefined();
			expect(job.status).toBe("done");
			// The English sign still draws in Liberation Mono, so it stays.
			expect(((await identifyMatroska(path)).attachments ?? []).map((a) => a.file_name).sort()).toEqual([
				"LiberationMono-Regular.ttf",
				"LiberationSans-Regular.ttf",
			]);
			const again = await checkFolderFonts(folder, [path], join(root, "scan2"), () => {});
			expect(again.missing).toEqual([]);
			expect(again.fonts!.map((f) => [f.family, f.languages.map((l) => [l.language, l.lines])])).toEqual([
				[
					"Liberation Sans",
					[
						["tr", 2],
						["en", 1],
					],
				],
				["Liberation Mono", [["en", 1]]],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
	90_000,
);

describe("closest carried font", () => {
	const carried = [
		{ family: "Open Sans", files: 12 },
		{ family: "Gandhi Sans", files: 12 },
		{ family: "Times New Roman", files: 3 },
		{ family: "Arial", files: 2 },
		{ family: "Fira Mono", files: 1 },
	];

	test("guesses the kind of a font from its name", () => {
		expect(fontKind("Arial Bold")).toBe("sans");
		expect(fontKind("Georgia")).toBe("serif");
		expect(fontKind("Noto Serif JP")).toBe("serif");
		expect(fontKind("Microsoft Sans Serif")).toBe("sans");
		expect(fontKind("Source Code Pro")).toBe("mono");
		expect(fontKind("Comic Sans MS")).toBe("script");
		expect(fontKind("Calligrapher")).toBe("script");
		expect(fontKind("TheSans OT 7B")).toBe("sans");
		expect(fontKind("Wingdings")).toBeUndefined();
	});

	test("prefers another weight of the family, then the same kind, then the most carried", () => {
		expect(closestFamily("Arial Black", carried)).toBe("Arial");
		expect(closestFamily("Arial-BoldItalic", carried)).toBe("Arial");
		expect(closestFamily("Georgia", carried)).toBe("Times New Roman");
		expect(closestFamily("Consolas", carried)).toBe("Fira Mono");
		expect(closestFamily("Verdana", carried)).toBe("Open Sans");
		expect(closestFamily("Wingdings", carried)).toBe("Open Sans");
		expect(closestFamily("Open Sans", [{ family: "Open Sans", files: 1 }])).toBeUndefined();
	});
});

describe("fonts in the videos", () => {
	const cps = (text: string) => new Set([...text].map((ch) => ch.codePointAt(0)!));
	const LATIN = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ ";
	const TURKISH = `${LATIN}şğıİçöüŞĞÇÖÜ`;
	const ass = (events: string[]) =>
		[
			"[V4+ Styles]",
			"Format: Name, Fontname, Bold, Italic",
			"Style: Default,Gandhi Sans,0,0",
			"Style: Sign,Big Brush,0,0",
			"[Events]",
			"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
			...events.map((e) => `Dialogue: 0,0:00:00.00,0:00:01.00,${e}`),
		].join("\n");

	test("counts the lines each track draws in each family, and the families that draw all of its text too", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-fonts-"));
		try {
			const font = (id: number, fileName: string, family: string, names: string[], bytes: number, hash: string) => {
				const path = join(root, fileName);
				writeFileSync(path, "x".repeat(bytes));
				return { id, fileName, family, names, path, hash };
			};
			const fonts = [
				font(1, "gandhi.ttf", "Gandhi Sans", ["gandhi sans"], 100, "a".repeat(64)),
				font(2, "brush.ttf", "Big Brush", ["big brush", "bigbrush-regular"], 5000, "b".repeat(64)),
				font(3, "brush-copy.ttf", "Big Brush", ["big brush"], 10, "b".repeat(64)),
				font(4, "spare.ttf", "Spare", ["spare"], 50, "c".repeat(64)),
			];
			const face = (family: string, names: string[], text: string, path?: string): CarriedFace => ({
				family,
				names,
				bold: false,
				italic: false,
				codepoints: cps(text),
				full: cps(text),
				...(path ? { path } : {}),
			});
			const faces = [
				face("Gandhi Sans", ["gandhi sans"], TURKISH, fonts[0]!.path),
				face("Big Brush", ["big brush", "bigbrush-regular"], TURKISH, fonts[1]!.path),
				face("Spare", ["spare"], LATIN),
			];
			const texts = new Map([
				[2, ass(["Default,,0,0,0,,Hello there", "Default,,0,0,0,,Again"])],
				[3, ass(["Sign,,0,0,0,,{\\pos(1,1)}Şehir", "Default,,0,0,0,,Merhaba {\\fnBigBrush-Regular}dünya", "Sign,,0,0,0,,{\\p1}m 0 0 l 1 1"])],
			]);
			// The Thai face has Latin too, but it is made for Thai.
			const library = [
				{ family: "Noto Sans", faces: [face("Noto Sans", ["noto sans"], TURKISH)], library: { size: 600, keys: ["latin"] } },
				{ family: "Noto Sans Thai", faces: [face("Noto Sans Thai", ["noto sans thai"], TURKISH)], library: { size: 200, keys: ["th"] } },
			];
			const details = new Map<string, FontDetail>();
			const previews: FontPreviews = { dir: join(root, "previews"), files: new Map() };
			mkdirSync(previews.dir);
			const usage = usageByName(texts);
			expect(usage.get("big brush")!.samples).toEqual(["Şehir"]);
			const out = fileFonts(
				fonts,
				faces,
				usage,
				new Map([
					["bigbrush-regular", "BigBrush-Regular"],
					["big brush", "Big Brush"],
				]),
				library,
				details,
				previews,
			);
			const byKey = new Map(out.map((f) => [f.key, f]));
			// Spare has every letter of the dialogue, though not of the sign.
			const latinFits = [{ family: "Big Brush" }, { family: "Spare" }, { family: "Noto Sans", library: true }];
			expect(byKey.get("gandhi sans")).toMatchObject({
				size: 100,
				tracks: [
					{ id: 2, lines: 2, samples: ["Hello there", "Again"], fits: latinFits },
					{ id: 3, lines: 1, samples: ["Merhaba"], fits: latinFits },
				],
			});
			// The second face of Big Brush counts toward the family, and the drawing toward nothing.
			const brush = byKey.get("big brush")!;
			expect([brush.size, brush.attachments.length, brush.names, brush.tracks.map((t) => [t.id, t.lines])]).toEqual([
				5010,
				2,
				["Big Brush", "BigBrush-Regular"],
				[[3, 2]],
			]);
			expect(brush.chars).toBe(
				[...cps("Şehirdünya")]
					.sort((a, b) => a - b)
					.map((cp) => String.fromCodePoint(cp))
					.join(""),
			);
			// Spare has no ş, so it cannot take Big Brush's text.
			expect(brush.tracks[0]!.fits).toEqual([{ family: "Gandhi Sans" }, { family: "Noto Sans", library: true }]);
			expect(byKey.get("spare")).toMatchObject({ tracks: [], chars: "" });
			// Copies with the same bytes share one preview.
			expect(details.get("big brush")!.preview).toBe("b".repeat(32));
			expect(previews.files.size).toBe(3);
			expect(existsSync(previews.files.get("b".repeat(32))!)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	const carried = (key: string, family: string, id: number, size: number, extra: Partial<FontCheckFileFont> = {}): FontCheckFileFont => ({
		key,
		family,
		attachments: [{ id, fileName: `${key}.ttf` }],
		size,
		names: [family],
		tracks: [],
		chars: "",
		...extra,
	});
	type Fits = FontCheckFileFont["tracks"][number]["fits"];
	const track = (id: number, lines: number, fits: Fits, samples = ["Şehir"]) => ({ id, lines, samples, fits });
	const brush = (id: number, tracks: FontCheckFileFont["tracks"]) =>
		carried("big brush", "Big Brush", id, 4_000_000, { names: ["Big Brush", "BigBrush-Regular"], tracks, chars: "Şehir" });
	const files: FontCheckFile[] = [
		{
			...file("E01.mkv", [], ["Big Brush", "Gandhi Sans", "Noto Sans"]),
			tracks: [sub(2, "en"), sub(3, "tr"), sub(4, "sl")],
			fonts: [
				brush(5, [
					track(3, 4, [{ family: "Gandhi Sans" }, { family: "Noto Sans Display", library: true }]),
					// Gandhi Sans lacks the sl letters, so only the library family takes them.
					track(4, 4, [{ family: "Noto Sans Display", library: true }], ["Očitno"]),
				]),
				carried("gandhi sans", "Gandhi Sans", 6, 100, { tracks: [track(2, 300, [{ family: "Big Brush" }], ["Hi"])], chars: "Hi" }),
				carried("noto sans", "Noto Sans", 7, 500, { rabbit: true, tracks: [track(3, 280, [{ family: "Gandhi Sans" }], ["Hi"])], chars: "Hi" }),
			],
		},
		{
			...file("E02.mkv", [], ["Big Brush"]),
			tracks: [sub(2, "en"), sub(3, "tr")],
			fonts: [brush(5, [track(3, 2, [{ family: "Noto Sans Display", library: true }])])],
		},
		{ ...file("E03.mkv", [], ["Big Brush"]), tracks: [sub(2, "en")], fonts: [brush(9, [])] },
	];

	test("sums each family over the videos, the largest first, with its lines by language and what can replace it", () => {
		const result = summarizeFontCheck("/show", files, new Map());
		expect(result.fonts!.map((f) => [f.family, f.files, f.size, f.lines])).toEqual([
			["Big Brush", 3, 12_000_000, 10],
			["Noto Sans", 1, 500, 280],
			["Gandhi Sans", 1, 100, 300],
		]);
		const [big] = result.fonts!;
		expect(big!.languages).toEqual([
			{
				language: "tr",
				files: 2,
				lines: 6,
				samples: ["Şehir"],
				replacements: [
					{ family: "Noto Sans Display", files: 2, library: { size: 0 } },
					{ family: "Gandhi Sans", files: 1 },
				],
			},
			{ language: "sl", files: 1, lines: 4, samples: ["Očitno"], replacements: [{ family: "Noto Sans Display", files: 1, library: { size: 0 } }] },
		]);
		expect(result.fonts![1]!.rabbit).toBe(true);
	});

	test("points the lines of a language at the new family where it fits, and removes a family no line draws in anymore", () => {
		const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-replace-"));
		try {
			const result = summarizeFontCheck("/show", files, new Map());
			const { plans, unreachable } = buildFontCheckPlans(
				result,
				{
					maps: [],
					replace: [
						{ key: "big brush", language: "tr", to: "Gandhi Sans" },
						{ key: "noto sans", language: "tr", to: "Gandhi Sans" },
					],
					replaceTarget: true,
				},
				[],
				join(root, "work"),
			);
			// The sl lines of E01 still draw in Big Brush, so it stays there.
			expect(plans.map((p) => [p.targetPath, p.fontFix!.maps, p.fontFix!.remove])).toEqual([
				[
					"/show/E01.mkv",
					[
						{ from: "Big Brush", to: "Gandhi Sans", tracks: [3] },
						{ from: "BigBrush-Regular", to: "Gandhi Sans", tracks: [3] },
					],
					undefined,
				],
				// A video that carries it unused only loses it.
				["/show/E03.mkv", [], [{ id: 9, fileName: "big brush.ttf" }]],
			]);
			// E02 lacks Gandhi Sans, so its Big Brush stays, and Rabbit's own face is never replaced.
			expect(unreachable).toEqual([{ fileName: "E02.mkv", font: "Big Brush", to: "Gandhi Sans" }]);

			const libraryFont = join(root, "display.ttf");
			writeFileSync(libraryFont, "x");
			const withLibrary = buildFontCheckPlans(
				result,
				{
					maps: [],
					replace: [
						{ key: "big brush", language: "tr", to: "Noto Sans Display" },
						{ key: "big brush", language: "sl", to: "Noto Sans Display" },
					],
					replaceTarget: true,
				},
				[],
				join(root, "work"),
				[{ path: libraryFont, fileName: "display.ttf", family: "Noto Sans Display", names: ["noto sans display"] }],
			);
			expect(
				withLibrary.plans.map((p) => [p.targetPath, p.fontFix!.maps.map((m) => m.tracks), p.fontFix!.attachments.map((a) => a.fileName), p.fontFix!.remove]),
			).toEqual([
				["/show/E01.mkv", [[3], [3], [4], [4]], ["display.ttf"], [{ id: 5, fileName: "big brush.ttf" }]],
				["/show/E02.mkv", [[3], [3]], ["display.ttf"], [{ id: 5, fileName: "big brush.ttf" }]],
				["/show/E03.mkv", [], [], [{ id: 9, fileName: "big brush.ttf" }]],
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	describe("letters a font lacks", () => {
		const fit = (family: string, library = false) => ({ family, ...(library ? { library: true as const } : {}) });
		const episode = (name: string): FontCheckFile => ({
			...file(name, [], ["DPix_8pt", "Open Sans", "Liberation Sans", "Cut Sans"]),
			tracks: [sub(2, "ru"), sub(3, "sl"), sub(4, "en")],
			fonts: [
				carried("dpix_8pt", "DPix_8pt", 5, 80_000, {
					names: ["DPix_8pt"],
					tracks: [track(2, 14, [], ["Похоже"]), track(3, 14, [fit("Liberation Sans"), fit("Noto Sans", true)], ["Očitno"])],
				}),
				carried("open sans", "Open Sans", 6, 200_000, { tracks: [track(4, 300, [fit("Liberation Sans")], ["Hi"])] }),
				carried("cut sans", "Cut Sans", 7, 10_000, { rabbit: true, tracks: [track(4, 5, [], ["Hi"])] }),
				carried("liberation sans", "Liberation Sans", 8, 400_000, { tracks: [track(4, 10, [], ["Hi"])] }),
			],
			gaps: [
				{
					key: "dpix_8pt\nLatin",
					tracks: [3],
					lines: 3,
					trackLines: [3],
					missing: "č",
					has: "Oitno",
					fits: [
						{ family: "Liberation Sans", keep: "" },
						{ family: "Noto Sans", keep: "", library: true },
					],
				},
				{ key: "open sans\nSymbols", tracks: [4], lines: 2, trackLines: [2], missing: "♪", has: "", fits: [{ family: "Liberation Sans", keep: "" }] },
				{ key: "cut sans\nLatin", tracks: [4], lines: 1, trackLines: [1], missing: "é", has: "", fits: [], restorable: true },
			],
		});
		const folder = [episode("E01.mkv"), episode("E02.mkv")];

		test("marks the lines of a language with letters the font lacks, first, with the fixes and the one to suggest", () => {
			const result = summarizeFontCheck(
				"/show",
				folder,
				new Map(),
				new Map([["dpix_8pt\nLatin", { font: "DPix_8pt", script: "Latin", samples: ["Očitno ne razumeš"] }]]),
			);
			// Fonts with a problem come first, the largest of them first.
			expect(result.fonts!.map((f) => f.family)).toEqual(["Open Sans", "DPix_8pt", "Cut Sans", "Liberation Sans"]);
			const dpix = result.fonts!.find((f) => f.key === "dpix_8pt")!;
			expect(dpix.languages.map((l) => l.language)).toEqual(["sl", "ru"]);
			expect(dpix.languages[1]!.problem).toBeUndefined();
			// A letter is missing, so all the Slovenian lines go to a font the videos carry.
			expect(dpix.languages[0]!.problem).toEqual({
				missing: "č",
				lines: 6,
				files: 2,
				samples: ["Očitno ne razumeš"],
				gaps: ["dpix_8pt\nLatin"],
				fallbacks: [
					{ family: "Liberation Sans", files: 2 },
					{ family: "Noto Sans", files: 2, library: { size: 0 } },
				],
				suggestion: { kind: "replace", family: "Liberation Sans" },
			});
			// Only a symbol is missing, so only the text with it moves.
			const open = result.fonts!.find((f) => f.key === "open sans")!;
			expect(open.languages[0]!.problem!.suggestion).toEqual({ kind: "fallback", family: "Liberation Sans" });
			// Rabbit cut the letter out, so it gives it back.
			const cut = result.fonts!.find((f) => f.key === "cut sans")!;
			expect(cut.languages[0]!.problem).toMatchObject({ missing: "é", restorable: 2, suggestion: { kind: "restore" } });
		});

		test("draws the text with missing letters of one language in another font, and none of the lines already moved", () => {
			const root = mkdtempSync(join(tmpdir(), "rabbit-fontcheck-letters-"));
			try {
				const result = summarizeFontCheck("/show", folder, new Map());
				const { plans } = buildFontCheckPlans(
					result,
					{
						maps: [],
						replace: [{ key: "dpix_8pt", language: "sl", to: "Liberation Sans" }],
						fallbacks: [
							{ key: "open sans\nSymbols", language: "en", to: "Liberation Sans" },
							{ key: "dpix_8pt\nLatin", language: "sl", to: "Liberation Sans" },
						],
						replaceTarget: true,
					},
					[],
					join(root, "work"),
				);
				expect(plans).toHaveLength(2);
				expect(plans[0]!.fontFix).toMatchObject({
					maps: [{ from: "DPix_8pt", to: "Liberation Sans", tracks: [3] }],
					fallbacks: [{ from: "open sans", to: "Liberation Sans", chars: "♪", keep: "", tracks: [4] }],
				});
				// The Russian lines still draw in DPix_8pt.
				expect(plans[0]!.fontFix!.remove).toBeUndefined();
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		test("renames and draws in a fallback only in the tracks a fix names", () => {
			const doc = [
				"[V4+ Styles]",
				"Format: Name, Fontname",
				"Style: Sign,DPix_8pt",
				"[Events]",
				"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
				"Dialogue: 0,0:00:00.00,0:00:01.00,Sign,,0,0,0,,Očitno",
			].join("\n");
			const fix = {
				maps: [{ from: "DPix_8pt", to: "Liberation Sans", tracks: [3] }],
				fallbacks: [{ from: "DPix_8pt", to: "Noto Sans", chars: "č", keep: "", tracks: [5] }],
				attachments: [],
				workDir: "/tmp/x",
			};
			expect(applyFontFix(doc, fix, 3)).toContain("Style: Sign,Liberation Sans");
			expect(applyFontFix(doc, fix, 5)).toContain("\\fnNoto Sans");
			expect(applyFontFix(doc, fix, 2)).toBe(doc);
		});
	});
});
