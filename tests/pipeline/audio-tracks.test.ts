import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getDefaultJobSettings } from "../../src/core/config";
import type { AppConfig, AudioTracksPlan, Job } from "../../src/core/types";
import { analyzeAudioTiming } from "../../src/pipeline/audio-timing";
import {
	buildAudioSyncPlans,
	buildAudioTracksMkvmergeArgs,
	buildAudioTracksPlan,
	inspectAudioTracksFile,
	planAudioTracks,
	runAudioTracksJob,
	sanitizeAudioTracksPlan,
	type AudioTracksFile,
	type AudioTracksFileTrack,
} from "../../src/pipeline/audio-tracks";
import { identifyMatroska, type MkvIdentification } from "../../src/pipeline/repair";
import { command, RATE, speechLike, writeWav } from "./release-fixtures";

function track(index: number, language: string, codec: string, channels: number, extra: Partial<AudioTracksFileTrack> = {}): AudioTracksFileTrack {
	const kind = extra.kind ?? "main";
	return {
		index,
		language,
		codec,
		channels,
		channelLayout: channels === 6 ? "5.1(side)" : "stereo",
		delayMs: 0,
		title: extra.currentName ?? "",
		currentName: "",
		kind,
		format: `${codec} ${channels}`,
		isDefault: false,
		isCommentaryFlag: kind === "commentary",
		isVisualImpairedFlag: false,
		isHearingImpaired: false,
		signature: `${language}|${kind}|${codec}|${channels}`,
		...extra,
	};
}

const settings = { ...getDefaultJobSettings(), audioLanguages: ["jpn", "eng"], audioLanguagePriority: ["jpn", "eng", "*"] };
const file: AudioTracksFile = {
	path: "/v/show.mkv",
	name: "show.mkv",
	tracks: [
		track(1, "eng", "flac", 6, { isDefault: true }),
		track(2, "jpn", "opus", 2, { bitrate: 96_000, isOriginal: true }),
		track(3, "ger", "aac", 2),
		track(4, "eng", "ac3", 2, { kind: "commentary", currentName: "Commentary [GRP]", title: "Commentary [GRP]" }),
	],
};

describe("planAudioTracks", () => {
	const plan = planAudioTracks(file, settings);
	const of = (id: number) => plan.tracks.find((t) => t.trackId === id)!;

	it("keeps, orders and encodes the tracks as an encode would", () => {
		expect(plan.tracks.map((t) => [t.trackId, t.position, t.action])).toEqual([
			[2, 0, "copy"],
			[1, 1, "encode"],
			[4, 2, "encode"],
			[3, null, "remove"],
		]);
		expect(of(2).reason).toBe(`Already Opus at or under ${settings.audioBitrates.stereo} kbps`);
		expect(of(1)).toMatchObject({ bitrate: settings.audioBitrates["5.1"], reason: `At ${settings.audioBitrates["5.1"]} kbps` });
		expect(of(3).reason).toBe("Not one of your audio languages");
	});

	it("names and flags them as an encode does", () => {
		expect(plan.tracks.map((t) => [t.trackName, t.isDefault])).toEqual([
			["", true],
			["", true],
			["Commentary [GRP]", false],
			["", false],
		]);
		expect(plan.changes).toEqual(["2 tracks encoded to Opus", "1 track removed", "reordered", "1 track renamed or reflagged"]);
	});

	it("follows a choice for every track of its kind", () => {
		const kept = planAudioTracks(file, settings, { "ger|main|aac|2": "copy", "eng|main|flac|6": "copy" });
		expect(kept.tracks.map((t) => [t.trackId, t.action])).toEqual([
			[2, "copy"],
			[1, "copy"],
			[4, "encode"],
			[3, "copy"],
		]);
		expect(kept.tracks.find((t) => t.trackId === 3)!.suggested).toBe("remove");
	});

	it("leaves a file alone when its audio is already as the settings want it", () => {
		const done: AudioTracksFile = { ...file, tracks: [track(2, "jpn", "opus", 2, { bitrate: 96_000, isDefault: true })] };
		const unchanged = planAudioTracks(done, settings);
		expect(unchanged.changes).toEqual([]);
		expect(buildAudioTracksPlan(unchanged, done, true)).toBeNull();
	});

	it("copies everything when the settings copy audio", () => {
		const copy = planAudioTracks(file, { ...settings, audioEncode: "copy" });
		expect(copy.tracks.filter((t) => t.position !== null).every((t) => t.action === "copy")).toBe(true);
	});

	it("builds a job with the kept tracks in their new order", () => {
		const job = buildAudioTracksPlan(plan, file, false)!;
		expect(job.tracks.map((t) => [t.trackId, t.action, t.isDefault, t.isCommentary, t.isOriginal])).toEqual([
			[2, "copy", true, false, true],
			[1, "encode", true, false, false],
			[4, "encode", false, true, false],
		]);
		expect(job.replaceTarget).toBe(false);
	});
});

describe("lining a track up with another", () => {
	const eng = "eng|main|flac|6";
	const jpn = "jpn|main|opus|2";
	const commentary = "eng|commentary|ac3|2";

	it("plans every track of a kind against the first track of the other kind", () => {
		const plan = planAudioTracks(file, settings, {}, { [jpn]: eng, [commentary]: eng });
		expect(plan.tracks.map((t) => [t.trackId, t.syncTo])).toEqual([
			[2, 1],
			[1, undefined],
			[4, 1],
			[3, undefined],
		]);
		expect(plan.changes).toContain("2 tracks lined up");
		expect(plan.onlySync).toBeUndefined();
		const job = buildAudioTracksPlan(plan, file, true)!;
		expect(job.tracks.map((t) => t.syncTo)).toEqual([1, undefined, 1]);
		expect(job.onlySync).toBeUndefined();
	});

	it("never moves the track others are lined up with, nor lines up a removed one", () => {
		expect(planAudioTracks(file, settings, {}, { [jpn]: eng, [eng]: jpn }).tracks.some((t) => t.syncTo !== undefined)).toBe(false);
		expect(planAudioTracks(file, settings, {}, { "ger|main|aac|2": eng }).tracks.some((t) => t.syncTo !== undefined)).toBe(false);
	});

	it("says when the timing is all that changes", () => {
		const opus = (index: number, language: string) => track(index, language, "opus", 2, { bitrate: 96_000, isDefault: true });
		const asIs: AudioTracksFile = { ...file, tracks: [opus(1, "jpn"), opus(2, "eng")] };
		expect(planAudioTracks(asIs, settings).changes).toEqual([]);
		const plan = planAudioTracks(asIs, settings, {}, { "eng|main|opus|2": "jpn|main|opus|2" });
		expect(plan.changes).toEqual(["1 track lined up"]);
		expect(plan.onlySync).toBe(true);
		expect(buildAudioTracksPlan(plan, asIs, true)).toMatchObject({ onlySync: true });
	});

	it("builds a job that keeps every track and moves the chosen ones", () => {
		const map = { scale: 1, pieces: [{ fromMs: 0, offsetMs: -1500 }] };
		const request = { files: [{ path: file.path, tracks: [{ trackId: 2, map }] }], replaceTarget: false };
		const [plan] = buildAudioSyncPlans([file], request, settings);
		expect(plan).toMatchObject({ targetPath: file.path, replaceTarget: false, onlySync: true });
		expect(plan!.tracks.map((t) => [t.trackId, t.action, t.syncMap])).toEqual([
			[1, "copy", undefined],
			[2, "copy", map],
			[3, "copy", undefined],
			[4, "copy", undefined],
		]);
		expect(plan!.tracks[3]).toMatchObject({ trackName: "Commentary [GRP]", isCommentary: true });
		expect(plan!.tracks[0]!.isDefault).toBe(true);
	});

	it("queues nothing for a move of nothing and refuses bad moves", () => {
		const still = { scale: 1, pieces: [{ fromMs: 0, offsetMs: 0 }] };
		const request = (tracks: unknown[]) => ({ files: [{ path: file.path, tracks }], replaceTarget: true }) as Parameters<typeof buildAudioSyncPlans>[1];
		expect(buildAudioSyncPlans([file], request([{ trackId: 2, map: still }]), settings)).toEqual([]);
		expect(() => buildAudioSyncPlans([file], request([{ trackId: 9, map: still }]), settings)).toThrow("has no audio track 9");
		expect(() => buildAudioSyncPlans([file], request([{ trackId: 2, map: { scale: 3, pieces: still.pieces } }]), settings)).toThrow(
			"Invalid audio speed change",
		);
		expect(() => buildAudioSyncPlans([file], request([{ trackId: 2, map: { scale: 1, pieces: [] } }]), settings)).toThrow("Invalid audio shift");
	});

	it("drops a track to line up with when the plan already says how far to move", () => {
		const raw = buildAudioTracksPlan(planAudioTracks(file, settings, {}, { [jpn]: eng }), file, true)!;
		raw.tracks[0]!.syncMap = { scale: 1, pieces: [{ fromMs: 0, offsetMs: 250 }] };
		expect(sanitizeAudioTracksPlan(raw).tracks[0]).toMatchObject({ syncMap: { scale: 1, pieces: [{ fromMs: 0, offsetMs: 250 }] } });
		expect(sanitizeAudioTracksPlan(raw).tracks[0]!.syncTo).toBeUndefined();
		expect(() => sanitizeAudioTracksPlan({ ...raw, tracks: [{ ...raw.tracks[1]!, syncTo: raw.tracks[1]!.trackId }] })).toThrow("Invalid track to line audio");
	});
});

describe("buildAudioTracksMkvmergeArgs", () => {
	const target: MkvIdentification = {
		tracks: [
			{ id: 0, type: "video", codec: "AV1", properties: {} },
			{ id: 1, type: "audio", codec: "FLAC", properties: {} },
			{ id: 2, type: "audio", codec: "Opus", properties: {} },
			{ id: 3, type: "audio", codec: "AAC", properties: {} },
			{ id: 4, type: "subtitles", codec: "ASS", properties: {} },
		],
	};

	it("copies kept tracks, reads encoded ones and drops the rest", () => {
		const plan = buildAudioTracksPlan(planAudioTracks(file, settings), file, true)!;
		const args = buildAudioTracksMkvmergeArgs({
			outputPath: "/v/out.mkv",
			plan,
			target,
			files: new Map([
				[1, "/t/1.opus"],
				[4, "/t/4.opus"],
			]),
		});
		expect(args[args.indexOf("--track-order") + 1]).toBe("0:0,0:2,1:0,2:0,0:4");
		expect(args[args.indexOf("--audio-tracks") + 1]).toBe("2");
		expect(args.slice(-1)).toEqual(["/t/4.opus"]);
		expect(args[args.indexOf("/t/1.opus") - 1]).toBe("0:0");
		expect(args).toContain("0:Commentary [GRP]");
		expect(args).not.toContain("--sync");
	});

	it("delays a track where it is read, in the video or in a file of its own", () => {
		const plan = buildAudioTracksPlan(planAudioTracks(file, settings, { "eng|main|flac|6": "copy", "eng|commentary|ac3|2": "copy" }), file, true)!;
		const args = buildAudioTracksMkvmergeArgs({
			outputPath: "/v/out.mkv",
			plan,
			target,
			files: new Map([[1, "/t/1.cut.mka"]]),
			delays: new Map([
				[1, 2500],
				[2, -1500],
			]),
		});
		expect(args[args.indexOf("--track-order") + 1]).toBe("0:0,0:2,1:0,0:4,0:4");
		expect(args[args.indexOf("--audio-tracks") + 1]).toBe("2,4");
		const syncs = args.flatMap((arg, i) => (arg === "--sync" ? [[args[i + 1], i < args.indexOf("/v/show.mkv") ? "video" : "file"]] : []));
		expect(syncs).toEqual([
			["2:-1500", "video"],
			["0:2500", "file"],
		]);
	});
});

const hasTools = ["ffmpeg", "mkvmerge", "mediainfo"].every((tool) => Bun.which(tool));

(hasTools ? describe : describe.skip)("redoing the audio of a video", () => {
	const root = mkdtempSync(join(tmpdir(), "rabbit-audio-tracks-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	async function makeVideo(name: string): Promise<string> {
		const out = join(root, name);
		await command([
			"ffmpeg",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=black:s=64x64:r=10:d=6",
			"-f",
			"lavfi",
			"-i",
			"sine=f=300:d=6",
			"-f",
			"lavfi",
			"-i",
			"sine=f=500:d=6",
			"-f",
			"lavfi",
			"-i",
			"sine=f=700:d=6",
			"-map",
			"0",
			"-map",
			"1",
			"-map",
			"2",
			"-map",
			"3",
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-c:a",
			"flac",
			"-metadata:s:a:0",
			"language=eng",
			"-metadata:s:a:1",
			"language=ger",
			"-metadata:s:a:2",
			"language=jpn",
			out,
		]);
		return out;
	}

	async function redo(path: string, id: string, overrides: Partial<Job["settings"]>): Promise<Job> {
		const jobSettings = { ...settings, ...overrides };
		const inspected = await inspectAudioTracksFile(path, jobSettings);
		const plan: AudioTracksPlan = buildAudioTracksPlan(planAudioTracks(inspected, jobSettings), inspected, true)!;
		const job = { id, kind: "audio", audioTracksPlan: plan, settings: jobSettings, status: "queued", steps: [] } as unknown as Job;
		const config = { tempDir: join(root, "tmp") } as AppConfig;
		mkdirSync(config.tempDir, { recursive: true });
		await runAudioTracksJob(job, config, (partial) => Object.assign(job, partial));
		return job;
	}

	it("removes and reorders tracks in place, keeping their codecs when audio is copied", async () => {
		const path = await makeVideo("copy.mkv");
		const job = await redo(path, "tracks1", { audioEncode: "copy" });
		expect(job.error).toBeUndefined();
		expect(job.outputFilename).toBe(path);
		const audio = (await identifyMatroska(path)).tracks!.filter((t) => t.type === "audio");
		expect(audio.map((t) => [t.properties.language, t.codec, !!t.properties.default_track])).toEqual([
			["jpn", "FLAC", true],
			["eng", "FLAC", true],
		]);
	}, 60_000);

	/** A video whose Japanese track plays `lateSeconds` after its English one. The two share their audio, as dubs share music and effects. */
	async function makeDubbed(name: string, lateSeconds: number, seconds = 60): Promise<string> {
		const out = join(root, name);
		const [engWav, jpnWav] = [join(root, `${name}.eng.wav`), join(root, `${name}.jpn.wav`)];
		const audio = speechLike(seconds, 1);
		writeWav(engWav, audio);
		writeWav(jpnWav, speechLike(lateSeconds, 7).subarray(0, Math.round(lateSeconds * RATE)), audio);
		await command([
			"ffmpeg",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			`color=black:s=64x64:r=10:d=${seconds}`,
			"-i",
			engWav,
			"-i",
			jpnWav,
			"-map",
			"0:v",
			"-map",
			"1:a",
			"-map",
			"2:a",
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-c:a",
			"flac",
			"-metadata:s:a:0",
			"language=eng",
			"-metadata:s:a:1",
			"language=jpn",
			"-t",
			String(seconds),
			out,
		]);
		return out;
	}

	async function runPlan(plan: AudioTracksPlan, id: string): Promise<Job> {
		const jobSettings = { ...settings, audioEncode: "copy" as const };
		const job = { id, kind: "audio", audioTracksPlan: plan, settings: jobSettings, status: "queued", steps: [] } as unknown as Job;
		const config = { tempDir: join(root, "tmp") } as AppConfig;
		mkdirSync(config.tempDir, { recursive: true });
		await runAudioTracksJob(job, config, (partial) => Object.assign(job, partial));
		return job;
	}

	const timingOf = async (path: string) =>
		(await analyzeAudioTiming(path, join(root, "tmp"), { language: "eng" })).tracks.find((t) => t.status !== "reference")!;

	it("lines a late dub up with the other one when the job runs, keeping its codec", async () => {
		const path = await makeDubbed("late.mkv", 2);
		const jobSettings = { ...settings, audioEncode: "copy" as const };
		const inspected = await inspectAudioTracksFile(path, jobSettings);
		const [eng, jpn] = inspected.tracks;
		const planned = planAudioTracks(inspected, jobSettings, {}, { [jpn!.signature]: eng!.signature });
		const job = await runPlan(buildAudioTracksPlan(planned, inspected, false)!, "sync1");
		expect(job.error).toBeUndefined();
		expect(job.steps.map((step) => step.label)).toEqual(["Inspect files", "Align timing", "Prepare audio", "Stream-copy remux"]);
		expect(job.steps[1]!.detail).toContain("moving by -2.00 s");
		expect(job.steps[2]!.detail).toBe("1 copied with a delay");
		expect(job.outputFilename).toBe(join(root, "late.audio.mkv"));
		const audio = (await identifyMatroska(job.outputFilename!)).tracks!.filter((t) => t.type === "audio");
		expect(audio.map((t) => t.codec)).toEqual(["FLAC", "FLAC"]);
		expect((await timingOf(job.outputFilename!)).status).toBe("synced");
	}, 60_000);

	it("moves a track by what a timing check found, and ends it with the video", async () => {
		const path = await makeDubbed("early.mkv", 0);
		const inspected = await inspectAudioTracksFile(path, settings);
		const jpn = inspected.tracks[1]!;
		const map = { scale: 1, pieces: [{ fromMs: 0, offsetMs: 3000 }] };
		const [plan] = buildAudioSyncPlans([inspected], { files: [{ path, tracks: [{ trackId: jpn.index, map }] }], replaceTarget: true }, settings);
		const job = await runPlan(plan!, "sync2");
		expect(job.error).toBeUndefined();
		expect(job.steps[2]!.detail).toBe("1 copied with a delay and ended with the video");
		const found = await timingOf(path);
		expect(found.status).toBe("off");
		expect(found.map).toEqual({ scale: 1, pieces: [{ fromMs: 0, offsetMs: -3000 }] });
		const identified = await identifyMatroska(path);
		const audio = identified.tracks!.filter((t) => t.type === "audio");
		expect(audio.map((t) => [t.properties.language, t.codec])).toEqual([
			["eng", "FLAC"],
			["jpn", "FLAC"],
		]);
		// The moved track is cut where the video ends, so the file is no longer than it was.
		expect((identified.container?.properties?.duration ?? 0) / 1e9).toBeLessThan(60.5);
	}, 60_000);

	it("leaves a video alone when its tracks already line up or do not match", async () => {
		const path = await makeDubbed("fine.mkv", 0);
		const inspected = await inspectAudioTracksFile(path, settings);
		const [eng, jpn] = inspected.tracks;
		const still = { scale: 1, pieces: [{ fromMs: 0, offsetMs: 500 }] };
		const [base] = buildAudioSyncPlans([inspected], { files: [{ path, tracks: [{ trackId: jpn!.index, map: still }] }], replaceTarget: true }, settings);
		const measured = sanitizeAudioTracksPlan({
			...base!,
			tracks: base!.tracks.map((t) => (t.trackId === jpn!.index ? { ...t, syncMap: undefined, syncTo: eng!.index } : t)),
		});
		const before = statSync(path).mtimeMs;
		const job = await runPlan(measured, "sync3");
		expect(job.error).toBeUndefined();
		expect(job.status).toBe("done");
		expect(job.steps[1]!.detail).toContain("already lines up");
		expect(job.outputFilename).toBe(path);
		expect(statSync(path).mtimeMs).toBe(before);

		// Track 3 is a tone, which shares nothing with the speech of track 1.
		const other = await makeVideo("other.mkv");
		const tones = await inspectAudioTracksFile(other, settings);
		const [tonePlan] = buildAudioSyncPlans(
			[tones],
			{ files: [{ path: other, tracks: [{ trackId: tones.tracks[2]!.index, map: still }] }], replaceTarget: true },
			settings,
		);
		const failing = sanitizeAudioTracksPlan({
			...tonePlan!,
			tracks: tonePlan!.tracks.map((t) => (t.syncMap ? { ...t, syncMap: undefined, syncTo: tones.tracks[0]!.index } : t)),
		});
		const failed = await runPlan(failing, "sync4");
		expect(failed.status).toBe("error");
		expect(failed.error).toContain("does not match the reference");
	}, 60_000);

	it.skipIf(!Bun.which("opusenc"))(
		"encodes the kept tracks to Opus",
		async () => {
			const path = await makeVideo("opus.mkv");
			const job = await redo(path, "tracks2", {});
			expect(job.error).toBeUndefined();
			expect(job.steps[1]!.detail).toBe("2 encoded to Opus");
			const audio = (await identifyMatroska(path)).tracks!.filter((t) => t.type === "audio");
			expect(audio.map((t) => [t.properties.language, t.codec])).toEqual([
				["jpn", "Opus"],
				["eng", "Opus"],
			]);
		},
		60_000,
	);
});
