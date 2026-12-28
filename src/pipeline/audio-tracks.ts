import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "fs";
import { basename, dirname, extname, join, parse as parsePath } from "path";
import {
	audioDefaults,
	audioDetectOptions,
	audioTrackName,
	canKeepOpus,
	opusBitrateFor,
	opusencArgs,
	selectAudioStreams,
	sortAudioLikeEncode,
	type AudioDropReason,
	type AudioSettings,
} from "../audio/audio-step";
import { mapPool } from "../core/concurrency";
import { Logger } from "../core/logger";
import { CancelledError, humanSize, run } from "../core/process";
import type {
	AppConfig,
	AudioStreamInfo,
	AudioTimingSync,
	AudioTrackType,
	Job,
	JobSettings,
	JobStep,
	AudioTracksPlan,
	AudioTracksPlanTrack,
	SubtitleTimeMap,
} from "../core/types";
import type { Interval } from "../subsearch/cues";
import { cachedAudioEnvelope } from "../sync/audio-envelope";
import { detectAudioTrackType, normalizeLanguageGroup, sanitizeLanguageTag } from "../tracks/tracks";
import { judgeAudioTiming } from "./audio-timing";
import { resolveUniqueOutputPath } from "./output";
import { ffmpegProgress, mkvtoolnixProgress } from "./prepare-progress";
import { probeFile } from "./probe";
import {
	audioFileInfo,
	audioFormatLabel,
	audioTracksOf,
	checked,
	normalizedAudioArgs,
	OVERHANG_MS,
	planAudioSegments,
	syncedAudioArgs,
	videoDurationMs,
} from "./release-audio";
import { buildAudioTrimArgs, durationSeconds, identifyMatroska, type MkvIdentification } from "./repair";
import { describeTiming, isIdentityTiming } from "./repair-timing";
import { releaseLanguageKey, releaseLanguageName } from "./release-subs";

export type AudioTrackChoice = "auto" | "copy" | "encode" | "remove";
export type AudioTrackAction = "copy" | "encode" | "remove";

const KIND_LABELS: Record<AudioTrackType, string> = { main: "", commentary: "Commentary", descriptive: "Audio Description", karaoke: "Karaoke" };
const MAX_TRACKS = 64;
/** A track is moved by at most this much. */
const MAX_SYNC_OFFSET_MS = 6 * 3_600_000;
const MAX_SYNC_PIECES = 64;

/** An audio track of a video, with what ffprobe and mkvmerge know of it. `index` is the mkvmerge track ID. */
export interface AudioTracksFileTrack extends AudioStreamInfo {
	/** The title as the file has it. `title` may carry the kind a flag gives, so detection sees it. */
	currentName: string;
	kind: AudioTrackType;
	format: string;
	isDefault: boolean;
	isCommentaryFlag: boolean;
	isVisualImpairedFlag: boolean;
	isHearingImpaired: boolean;
	/** Same language, kind, codec and channels: the same track in another episode. */
	signature: string;
}

export interface AudioTracksFile {
	path: string;
	name: string;
	tracks: AudioTracksFileTrack[];
}

const cache = new Map<string, { key: string; file: AudioTracksFile }>();

/** Reads a video's audio tracks. Kept while the file is unchanged, so a grid can be planned again at once. */
export async function inspectAudioTracksFile(path: string, settings: AudioSettings, signal?: AbortSignal): Promise<AudioTracksFile> {
	const { size, mtimeMs } = statSync(path);
	const detect = audioDetectOptions(settings);
	const key = `${size}:${mtimeMs}:${JSON.stringify(detect)}`;
	const hit = cache.get(path);
	if (hit?.key === key) return hit.file;
	const [identified, probe] = await Promise.all([identifyMatroska(path, signal), probeFile(path)]);
	const mkvAudio = audioTracksOf(identified);
	if (mkvAudio.length !== probe.audioStreams.length) throw new Error(`${basename(path)}: mkvmerge and ffprobe see a different number of audio tracks`);
	const tracks = mkvAudio.map((t, i): AudioTracksFileTrack => {
		const s = probe.audioStreams[i]!;
		const fromTitle = detectAudioTrackType({ ...s, title: t.title }, detect);
		const kind = t.isCommentary ? "commentary" : t.isVisualImpaired ? "descriptive" : fromTitle;
		return {
			...s,
			index: t.id,
			language: t.language,
			// A flag says what the title may not, and the encode's filters read titles.
			title: kind !== fromTitle ? `${KIND_LABELS[kind]} ${t.title}`.trim() : t.title,
			currentName: t.title,
			kind,
			format: audioFormatLabel(t),
			isDefault: t.isDefault,
			isOriginal: t.isOriginal,
			isCommentaryFlag: t.isCommentary,
			isVisualImpairedFlag: t.isVisualImpaired,
			isHearingImpaired: t.isHearingImpaired,
			signature: [normalizeLanguageGroup(t.language), kind, t.codec, t.channels].join("|"),
		};
	});
	const file = { path, name: basename(path), tracks };
	cache.set(path, { key, file });
	return file;
}

export interface PlannedAudioTrack {
	trackId: number;
	signature: string;
	language: string;
	kind: AudioTrackType;
	format: string;
	currentName: string;
	/** What the settings do with it, and why. */
	suggested: AudioTrackAction;
	reason: string;
	action: AudioTrackAction;
	/** Opus kbps when encoded. */
	bitrate: number;
	/** Place among the tracks the video keeps, from 0, or null when removed. */
	position: number | null;
	trackName: string;
	isDefault: boolean;
	/** The track it is lined up with when the job runs. */
	syncTo?: number;
}

export interface AudioTracksFilePlan {
	path: string;
	name: string;
	/** Kept tracks in their new order, then the removed ones. */
	tracks: PlannedAudioTrack[];
	/** What the job would change, empty when the audio is already as the settings want it. */
	changes: string[];
	/** Lining tracks up is the only change, so the job may find nothing to do. */
	onlySync?: boolean;
}

function dropReason(reason: AudioDropReason | undefined, kind: AudioTrackType): string {
	if (reason === "ignored") return "Marked to be ignored";
	if (reason === "language") return "Not one of your audio languages";
	if (reason === "duplicate") return "A better track of the same language and kind is kept";
	return kind === "main" ? "A compatibility track, which your settings drop" : `${KIND_LABELS[kind]} is removed in your settings`;
}

/**
 * What an encode with these settings would do with a video's audio, without
 * touching its video: which tracks it keeps, in which order, which it encodes
 * to Opus, and the names and defaults it gives them. `choices` overrides the
 * settings for every track of a signature. `sync` names, per signature, the
 * signature of the track its tracks are lined up with, which is taken as
 * correct and so is never moved itself.
 */
export function planAudioTracks(
	file: AudioTracksFile,
	settings: AudioSettings & Pick<JobSettings, "audioEncode">,
	choices: Record<string, AudioTrackChoice> = {},
	sync: Record<string, string> = {},
): AudioTracksFilePlan {
	const dropped = new Map<number, AudioDropReason>();
	const selected = new Set(selectAudioStreams(file.tracks, settings, dropped).map((s) => s.index));
	const decided = file.tracks.map((t) => {
		const bitrate = opusBitrateFor(t, settings);
		let suggested: AudioTrackAction;
		let reason: string;
		if (!selected.has(t.index)) {
			suggested = "remove";
			reason = dropReason(dropped.get(t.index), t.kind);
		} else if (settings.audioEncode === "copy") {
			suggested = "copy";
			reason = "Your settings copy audio";
		} else if (canKeepOpus(t, bitrate)) {
			suggested = "copy";
			reason = `Already Opus at or under ${bitrate} kbps`;
		} else {
			suggested = "encode";
			reason = `At ${bitrate} kbps`;
		}
		const choice = choices[t.signature] ?? "auto";
		return { track: t, suggested, reason, bitrate, action: choice === "auto" ? suggested : choice };
	});

	const kept = sortAudioLikeEncode(
		decided.filter((d) => d.action !== "remove").map((d) => d.track),
		settings,
	);
	const defaults = audioDefaults(kept.map((t) => ({ language: t.language, trackType: t.kind })));
	const byId = new Map(decided.map((d) => [d.track.index, d]));
	const referenceOf = (t: AudioTracksFileTrack): number | undefined => {
		const wanted = sync[t.signature];
		if (!wanted || sync[wanted]) return undefined;
		const reference = file.tracks.find((other) => other.signature === wanted);
		return reference && reference.index !== t.index ? reference.index : undefined;
	};
	const view = (t: AudioTracksFileTrack, position: number | null): PlannedAudioTrack => {
		const d = byId.get(t.index)!;
		const syncTo = position === null ? undefined : referenceOf(t);
		return {
			trackId: t.index,
			signature: t.signature,
			language: t.language || "und",
			kind: t.kind,
			format: t.format,
			currentName: t.currentName,
			suggested: d.suggested,
			reason: d.reason,
			action: d.action,
			bitrate: d.bitrate,
			position,
			trackName: position === null ? t.currentName : audioTrackName(t.kind, t.currentName),
			isDefault: position === null ? t.isDefault : defaults[position]!,
			...(syncTo !== undefined ? { syncTo } : {}),
		};
	};
	const tracks = [...kept.map((t, i) => view(t, i)), ...file.tracks.filter((t) => !kept.includes(t)).map((t) => view(t, null))];

	const changes: string[] = [];
	const count = (action: AudioTrackAction) => decided.filter((d) => d.action === action).length;
	const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
	if (count("encode")) changes.push(`${plural(count("encode"), "track")} encoded to Opus`);
	if (count("remove")) changes.push(`${plural(count("remove"), "track")} removed`);
	const original = file.tracks.filter((t) => kept.includes(t)).map((t) => t.index);
	if (kept.some((t, i) => t.index !== original[i])) changes.push("reordered");
	const relabeled = tracks.filter(
		(p) =>
			p.position !== null &&
			(() => {
				const t = file.tracks.find((x) => x.index === p.trackId)!;
				return (
					p.trackName !== t.currentName ||
					p.isDefault !== t.isDefault ||
					(t.kind === "commentary") !== t.isCommentaryFlag ||
					(t.kind === "descriptive") !== t.isVisualImpairedFlag
				);
			})(),
	);
	if (relabeled.length) changes.push(`${plural(relabeled.length, "track")} renamed or reflagged`);
	const synced = tracks.filter((p) => p.syncTo !== undefined).length;
	const onlySync = synced > 0 && !changes.length;
	if (synced) changes.push(`${plural(synced, "track")} lined up`);
	return { path: file.path, name: file.name, tracks, changes, ...(onlySync ? { onlySync } : {}) };
}

/** The job that carries out a file's plan, or null when it changes nothing. */
export function buildAudioTracksPlan(plan: AudioTracksFilePlan, file: AudioTracksFile, replaceTarget: boolean): AudioTracksPlan | null {
	if (!plan.changes.length) return null;
	return sanitizeAudioTracksPlan({
		targetPath: plan.path,
		replaceTarget,
		tracks: plan.tracks
			.filter((p) => p.position !== null)
			.map((p) => {
				const t = file.tracks.find((x) => x.index === p.trackId)!;
				return {
					trackId: p.trackId,
					action: p.action === "encode" ? "encode" : "copy",
					bitrate: p.bitrate,
					language: p.language,
					trackName: p.trackName,
					isDefault: p.isDefault,
					isOriginal: !!t.isOriginal,
					isCommentary: p.kind === "commentary",
					isVisualImpaired: p.kind === "descriptive",
					isHearingImpaired: t.isHearingImpaired,
					...(p.syncTo !== undefined ? { syncTo: p.syncTo } : {}),
				};
			}),
		...(plan.onlySync ? { onlySync: true } : {}),
	});
}

/**
 * The jobs that move the tracks a timing check found off, one per video.
 * Every track stays as it is, with its codec, name and flags. Only the
 * chosen ones are moved.
 */
export function buildAudioSyncPlans(files: AudioTracksFile[], sync: AudioTimingSync, settings: AudioSettings): AudioTracksPlan[] {
	const byPath = new Map(files.map((file) => [file.path, file]));
	return sync.files.flatMap((request) => {
		const file = byPath.get(request.path);
		if (!file) throw new Error(`${basename(request.path)} was not read`);
		const moves = new Map<number, AudioTimingSync["files"][number]["tracks"][number]>();
		for (const item of request.tracks) {
			const trackId = Number(item?.trackId);
			if (!file.tracks.some((t) => t.index === trackId)) throw new Error(`${file.name} has no audio track ${item?.trackId}`);
			if (moves.has(trackId)) throw new Error(`Audio track ${trackId} of ${file.name} is moved twice`);
			const map = sanitizeSyncMap(item.map);
			const removed = sanitizeSyncRemoved(item.removed);
			if (!isIdentityTiming(map, removed)) moves.set(trackId, { trackId, map, removed });
		}
		if (!moves.size) return [];
		return [
			sanitizeAudioTracksPlan({
				targetPath: file.path,
				replaceTarget: sync.replaceTarget,
				onlySync: true,
				tracks: file.tracks.map((t) => {
					const move = moves.get(t.index);
					return {
						trackId: t.index,
						action: "copy",
						bitrate: opusBitrateFor(t, settings),
						language: t.language || "und",
						trackName: t.currentName,
						isDefault: t.isDefault,
						isOriginal: !!t.isOriginal,
						isCommentary: t.isCommentaryFlag,
						isVisualImpaired: t.isVisualImpairedFlag,
						isHearingImpaired: t.isHearingImpaired,
						...(move ? { syncMap: move.map, ...(move.removed?.length ? { syncRemoved: move.removed } : {}) } : {}),
					};
				}),
			}),
		];
	});
}

function sanitizeSyncMap(raw: unknown): SubtitleTimeMap {
	const map = raw as SubtitleTimeMap | undefined;
	const scale = Number(map?.scale);
	if (!Number.isFinite(scale) || scale < 0.9 || scale > 1.1) throw new Error("Invalid audio speed change");
	if (!Array.isArray(map?.pieces) || !map.pieces.length || map.pieces.length > MAX_SYNC_PIECES) throw new Error("Invalid audio shift");
	const pieces = map.pieces.map((piece) => ({ fromMs: Math.round(Number(piece?.fromMs)), offsetMs: Math.round(Number(piece?.offsetMs)) }));
	for (const [index, piece] of pieces.entries()) {
		if (!Number.isFinite(piece.fromMs) || !Number.isFinite(piece.offsetMs) || piece.fromMs < 0 || Math.abs(piece.offsetMs) > MAX_SYNC_OFFSET_MS)
			throw new Error("Invalid audio shift");
		if (index === 0 ? piece.fromMs !== 0 : piece.fromMs <= pieces[index - 1]!.fromMs) throw new Error("Invalid audio shift");
	}
	return { scale, pieces };
}

function sanitizeSyncRemoved(raw: unknown): Interval[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > MAX_SYNC_PIECES) throw new Error("Invalid audio parts to leave out");
	return raw.map((item) => {
		const startMs = Math.round(Number(item?.startMs));
		const endMs = Math.round(Number(item?.endMs));
		if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) throw new Error("Invalid audio parts to leave out");
		return { startMs, endMs };
	});
}

/** Normalizes a plan read from the queue file before it reaches mkvmerge. */
export function sanitizeAudioTracksPlan(raw: AudioTracksPlan): AudioTracksPlan {
	if (typeof raw?.targetPath !== "string" || !raw.targetPath) throw new Error("The audio plan has no video");
	if (!Array.isArray(raw.tracks) || raw.tracks.length > MAX_TRACKS) throw new Error("Invalid audio tracks");
	const seen = new Set<number>();
	const tracks = raw.tracks.map((t): AudioTracksPlanTrack => {
		const trackId = Number(t?.trackId);
		if (!Number.isInteger(trackId) || trackId < 0 || seen.has(trackId)) throw new Error("Invalid audio track");
		seen.add(trackId);
		const bitrate = Number(t.bitrate);
		if (t.action === "encode" && !(bitrate >= 6 && bitrate <= 1024)) throw new Error(`Invalid Opus bitrate for track ${trackId}`);
		const syncMap = t.syncMap === undefined ? undefined : sanitizeSyncMap(t.syncMap);
		const syncRemoved = syncMap ? sanitizeSyncRemoved(t.syncRemoved) : [];
		const syncTo = syncMap || t.syncTo === undefined ? undefined : Number(t.syncTo);
		if (syncTo !== undefined && (!Number.isInteger(syncTo) || syncTo < 0 || syncTo === trackId))
			throw new Error(`Invalid track to line audio ${trackId} up with`);
		return {
			trackId,
			action: t.action === "encode" ? "encode" : "copy",
			bitrate: Number.isFinite(bitrate) ? Math.round(bitrate) : 0,
			language: sanitizeLanguageTag(t.language, `audio ${trackId}`),
			trackName: typeof t.trackName === "string" ? t.trackName.trim().slice(0, 512) : "",
			isDefault: !!t.isDefault,
			isOriginal: !!t.isOriginal,
			isCommentary: !!t.isCommentary,
			isVisualImpaired: !!t.isVisualImpaired,
			isHearingImpaired: !!t.isHearingImpaired,
			...(syncTo !== undefined ? { syncTo } : {}),
			...(syncMap ? { syncMap, ...(syncRemoved.length ? { syncRemoved } : {}) } : {}),
		};
	});
	const syncing = tracks.some((t) => t.syncTo !== undefined || t.syncMap);
	return { targetPath: raw.targetPath, tracks, replaceTarget: raw.replaceTarget !== false, ...(raw.onlySync && syncing ? { onlySync: true } : {}) };
}

export function describeAudioTracksPlan(plan: AudioTracksPlan): string {
	if (plan.onlySync) return "Lining up audio tracks";
	const encoded = plan.tracks.filter((t) => t.action === "encode").length;
	return encoded ? `Encoding ${encoded} audio track(s) to Opus` : "Reordering and renaming audio tracks";
}

export interface AudioTracksType {
	signature: string;
	label: string;
	format: string;
	files: number;
	/** What the settings do with it, or "mixed" when that differs between files. */
	suggested: AudioTrackAction | "mixed";
	reason: string;
}

export interface AudioTracksScan {
	types: AudioTracksType[];
	files: AudioTracksFilePlan[];
}

/** Plans every file and sums up each kind of track, which is what a choice applies to. */
export async function scanAudioTracks(
	paths: string[],
	settings: AudioSettings & Pick<JobSettings, "audioEncode">,
	choices: Record<string, AudioTrackChoice>,
	sync: Record<string, string> = {},
	signal?: AbortSignal,
): Promise<AudioTracksScan> {
	const files = new Map<string, AudioTracksFile>();
	await mapPool(paths, 4, async (path) => {
		files.set(path, await inspectAudioTracksFile(path, settings, signal));
	});
	const plans = paths.map((path) => planAudioTracks(files.get(path)!, settings, choices, sync));
	const types = new Map<string, AudioTracksType & { order: number }>();
	for (const plan of plans) {
		for (const t of plan.tracks) {
			const type = types.get(t.signature);
			if (!type) {
				const key = releaseLanguageKey(t.language);
				types.set(t.signature, {
					signature: t.signature,
					label: [key ? releaseLanguageName(key) : "Unknown language", KIND_LABELS[t.kind]].filter(Boolean).join(" "),
					format: t.format,
					files: 1,
					suggested: t.suggested,
					reason: t.reason,
					order: t.position ?? 1000 + types.size,
				});
				continue;
			}
			type.files++;
			if (type.suggested !== t.suggested) {
				type.suggested = "mixed";
				type.reason = "Differs between files";
			}
		}
	}
	return {
		types: [...types.values()].sort((a, b) => a.order - b.order).map(({ order: _order, ...type }) => type),
		files: plans,
	};
}

function trackOptions(id: number, t: AudioTracksPlanTrack, withLanguage: boolean): string[] {
	return [
		...(withLanguage
			? [
					"--language",
					`${id}:${t.language}`,
					"--original-flag",
					`${id}:${t.isOriginal ? 1 : 0}`,
					"--hearing-impaired-flag",
					`${id}:${t.isHearingImpaired ? 1 : 0}`,
				]
			: []),
		"--track-name",
		`${id}:${t.trackName}`,
		"--default-track-flag",
		`${id}:${t.isDefault ? 1 : 0}`,
		"--forced-display-flag",
		`${id}:0`,
		"--commentary-flag",
		`${id}:${t.isCommentary ? 1 : 0}`,
		"--visual-impaired-flag",
		`${id}:${t.isVisualImpaired ? 1 : 0}`,
	];
}

/**
 * mkvmerge writing the video with only the planned audio, in the planned
 * order. A track is copied from the video, or read from its file in `files`
 * when it was encoded, rebuilt or cut. `delays` moves a track by that many
 * milliseconds as it is copied.
 */
export function buildAudioTracksMkvmergeArgs(options: {
	outputPath: string;
	plan: AudioTracksPlan;
	target: MkvIdentification;
	files: Map<number, string>;
	delays?: Map<number, number>;
}): string[] {
	const { outputPath, plan, target, files, delays = new Map<number, number>() } = options;
	const tracks = target.tracks ?? [];
	const missing = plan.tracks.find((t) => t.action === "encode" && !files.has(t.trackId));
	if (missing) throw new Error(`Encoded audio for track ${missing.trackId} is missing`);
	const copied = plan.tracks.filter((t) => !files.has(t.trackId));
	const read = plan.tracks.filter((t) => files.has(t.trackId));
	const order = [
		...tracks.filter((t) => t.type === "video").map((t) => `0:${t.id}`),
		...plan.tracks.map((t) => (files.has(t.trackId) ? `${read.indexOf(t) + 1}:0` : `0:${t.trackId}`)),
		...tracks.filter((t) => t.type !== "video" && t.type !== "audio").map((t) => `0:${t.id}`),
	];
	const delay = (id: number, t: AudioTracksPlanTrack) => (delays.get(t.trackId) ? ["--sync", `${id}:${delays.get(t.trackId)}`] : []);
	const args = ["mkvmerge", "--gui-mode", "-o", outputPath, "--track-order", order.join(",")];
	args.push(...(copied.length ? ["--audio-tracks", copied.map((t) => t.trackId).join(",")] : ["--no-audio"]));
	for (const t of copied) args.push(...delay(t.trackId, t), ...trackOptions(t.trackId, t, false));
	args.push(plan.targetPath);
	for (const t of read) args.push("--no-chapters", "--no-global-tags", "--no-track-tags", ...delay(0, t), ...trackOptions(0, t, true), files.get(t.trackId)!);
	return args;
}

/** ffmpeg copying one audio track up to `endSeconds` without encoding it, for the codecs mkvmerge cannot split, such as FLAC. */
export function audioCutArgs(path: string, audioOrder: number, endSeconds: number, outputPath: string): string[] {
	return [
		"ffmpeg",
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		"-i",
		path,
		"-map",
		`0:a:${audioOrder}`,
		"-map_chapters",
		"-1",
		"-map_metadata",
		"-1",
		"-c",
		"copy",
		"-t",
		endSeconds.toFixed(3),
		outputPath,
	];
}

interface TrackTiming {
	map: SubtitleTimeMap;
	removed: Interval[];
}

/** A track that only starts at another time is copied with a delay. Any other change means rebuilding it. */
function delayOf(timing: TrackTiming): number | null {
	return timing.map.scale === 1 && timing.map.pieces.length === 1 && !timing.removed.length ? Math.round(timing.map.pieces[0]!.offsetMs) : null;
}

/**
 * Encodes, removes, reorders and renames a video's audio tracks as its plan
 * says, copying the video and everything else. A track to line up with
 * another is compared with it first. One that only starts at another time
 * keeps its codec and is copied with a delay, cut where the video ends when
 * the delay pushes it past that. One with a speed change or a cut is rebuilt
 * on the video's timeline and encoded to Opus.
 */
export async function runAudioTracksJob(job: Job, config: AppConfig, updateJob: (partial: Partial<Job>) => void, signal?: AbortSignal): Promise<void> {
	if (!job.audioTracksPlan) throw new Error("Audio job has no plan");
	const plan = sanitizeAudioTracksPlan(job.audioTracksPlan);
	const tempDir = join(config.tempDir, job.id);
	mkdirSync(tempDir, { recursive: true });
	const stagePath = join(dirname(plan.targetPath), `.rabbit-audio-${job.id}.mkv`);
	const syncing = plan.tracks.some((t) => t.syncTo !== undefined || t.syncMap);
	const steps: JobStep[] = [
		{ label: "Inspect files", status: "pending", progress: 0 },
		...(syncing ? [{ label: "Align timing", status: "pending" as const, progress: 0 }] : []),
		{ label: syncing ? "Prepare audio" : "Encode audio", status: "pending", progress: 0 },
		{ label: "Stream-copy remux", status: "pending", progress: 0 },
	];
	const [S_INSPECT, S_ALIGN, S_ENCODE, S_MUX] = syncing ? [0, 1, 2, 3] : [0, -1, 1, 2];
	const setStep = (index: number, partial: Partial<JobStep>) => {
		const step = steps[index]!;
		if (partial.status === "active" && !step.startedAt) step.startedAt = Date.now();
		if ((partial.status === "done" || partial.status === "error") && !step.finishedAt) step.finishedAt = Date.now();
		Object.assign(step, partial);
		updateJob({
			steps: [...steps],
			progress: Math.round((steps.reduce((sum, item) => sum + item.progress, 0) / steps.length) * 100) / 100,
			currentStage: steps.find((item) => item.status === "active")?.label || job.currentStage,
		});
	};
	const checkCancelled = () => {
		if (signal?.aborted) throw new CancelledError();
	};

	try {
		if (!existsSync(plan.targetPath)) throw new Error("The video no longer exists");
		if (extname(plan.targetPath).toLowerCase() !== ".mkv") throw new Error("Audio tracks can only be changed in MKV files");
		if (existsSync(stagePath)) throw new Error(`Staging file already exists: ${stagePath}`);

		setStep(S_INSPECT, { status: "active", progress: 10 });
		updateJob({ status: "probing" });
		const [targetId, probe] = await Promise.all([identifyMatroska(plan.targetPath, signal), probeFile(plan.targetPath)]);
		checkCancelled();
		updateJob({ probe });
		const audio = audioTracksOf(targetId);
		for (const t of plan.tracks) if (!audio.some((a) => a.id === t.trackId)) throw new Error(`The video no longer has audio track ${t.trackId}`);
		setStep(S_INSPECT, { status: "done", progress: 100, detail: `${plan.tracks.length} of ${audio.length} audio track(s) kept` });

		const nameOf = (t: AudioTracksPlanTrack) => `${t.language} track ${t.trackId}`;
		const orderOf = (trackId: number) => audio.findIndex((a) => a.id === trackId);
		const warnings: string[] = [];
		const timings = new Map<number, TrackTiming>();
		if (syncing) {
			if (audio.length !== probe.audioStreams.length) throw new Error("mkvmerge and ffprobe see a different number of audio tracks");
			setStep(S_ALIGN, { status: "active", progress: 5, detail: "Comparing the audio tracks" });
			const envelope = (order: number) => cachedAudioEnvelope(plan.targetPath, probe.audioStreams[order]!.index, config.tempDir, signal);
			const toSync = plan.tracks.filter((t) => t.syncTo !== undefined || t.syncMap);
			const details: string[] = [];
			for (const [n, t] of toSync.entries()) {
				checkCancelled();
				const name = nameOf(t);
				let timing: TrackTiming | null = null;
				if (t.syncMap) timing = { map: t.syncMap, removed: t.syncRemoved ?? [] };
				else {
					const reference = orderOf(t.syncTo!);
					if (reference < 0) throw new Error(`The video no longer has audio track ${t.syncTo}`);
					const order = orderOf(t.trackId);
					const judged = judgeAudioTiming(
						await envelope(reference),
						await envelope(order),
						probe.audioStreams[reference]!.delayMs,
						probe.audioStreams[order]!.delayMs,
					);
					checkCancelled();
					if (judged.status === "off" && judged.map) timing = { map: judged.map, removed: judged.removed ?? [] };
					else if (judged.status !== "synced") {
						const why = judged.note ?? "Its timing cannot be judged";
						warnings.push(`Left ${name} as it is: ${why.charAt(0).toLowerCase()}${why.slice(1)}`);
						details.push(`${name} does not match`);
						continue;
					}
				}
				if (timing && !isIdentityTiming(timing.map, timing.removed)) {
					timings.set(t.trackId, timing);
					details.push(`${name} moving by ${describeTiming(timing.map, timing.removed)}`);
				} else details.push(`${name} already lines up`);
				setStep(S_ALIGN, { progress: Math.round(((n + 1) / toSync.length) * 100) });
			}
			for (const warning of warnings) Logger.warn(`[audio] ${warning}`);
			const detail = details.join(", ");
			setStep(S_ALIGN, { status: "done", progress: 100, detail: detail.charAt(0).toUpperCase() + detail.slice(1) });
			if (plan.onlySync && !timings.size) {
				if (warnings.length) throw new Error(warnings.join(". "));
				setStep(S_ENCODE, { status: "done", progress: 100, detail: "Nothing to move" });
				setStep(S_MUX, { status: "done", progress: 100, detail: "The video was left as it is" });
				updateJob({ status: "done", currentStage: "Complete", progress: 100, outputFilename: plan.targetPath, finishedAt: Date.now() });
				Logger.info(`[audio] Every track of ${basename(plan.targetPath)} already lines up`);
				return;
			}
		}

		const videoEndMs = videoDurationMs(targetId);
		const files = new Map<number, string>();
		const delays = new Map<number, number>();
		const work = plan.tracks.filter((t) => t.action === "encode" || timings.has(t.trackId));
		let encodedCount = 0;
		let cutCount = 0;
		setStep(S_ENCODE, { status: "active", progress: 0 });
		updateJob({ status: "encoding_audio" });
		for (const [n, t] of work.entries()) {
			checkCancelled();
			const order = orderOf(t.trackId);
			const name = nameOf(t);
			const timing = timings.get(t.trackId);
			const share = (part: number) => Math.round(((n + part) / work.length) * 100);
			const delay = timing ? delayOf(timing) : null;
			if (t.action === "copy" && delay !== null) {
				delays.set(t.trackId, delay);
				const lastsMs = audio[order]!.durationMs || Math.round(durationSeconds(targetId) * 1000);
				const endsMs = (probe.audioStreams[order]?.delayMs ?? 0) + lastsMs + delay;
				if (delay > 0 && videoEndMs > 0 && endsMs > videoEndMs + OVERHANG_MS) {
					if (delay >= videoEndMs) throw new Error(`None of ${name} falls inside the video once it is moved`);
					const cut = join(tempDir, `audio_${t.trackId}.cut.mka`);
					setStep(S_ENCODE, { progress: share(0), detail: `Ending ${name} with the video` });
					const endSeconds = (videoEndMs - delay) / 1000;
					const split = await run(buildAudioTrimArgs(plan.targetPath, t.trackId, endSeconds, cut), { signal });
					checkCancelled();
					if ((split.code !== 0 && split.code !== 1) || !existsSync(cut)) {
						rmSync(cut, { force: true });
						await checked(audioCutArgs(plan.targetPath, order, endSeconds, cut), `Ending ${name} with the video`, signal);
					}
					files.set(t.trackId, cut);
					cutCount++;
				}
				continue;
			}
			const flac = join(tempDir, `audio_${t.trackId}.flac`);
			const opus = join(tempDir, `audio_${t.trackId}.opus`);
			const bitrate =
				t.bitrate >= 6
					? t.bitrate
					: opusBitrateFor({ channelLayout: probe.audioStreams[order]?.channelLayout ?? "", channels: audio[order]!.channels }, job.settings);
			setStep(S_ENCODE, { progress: share(0), detail: `Decoding ${name}` });
			await checked(normalizedAudioArgs(plan.targetPath, order, probe.audioStreams[order]?.delayMs ?? 0, flac), `Decoding ${name}`, signal);
			let source = flac;
			if (timing) {
				const info = await audioFileInfo(flac, signal);
				if (!info.sampleRate) throw new Error(`Could not read the sample rate of ${name}`);
				const segments = planAudioSegments(timing.map, timing.removed, info.durationMs || audio[order]!.durationMs, videoEndMs || Infinity);
				if (!segments.length) throw new Error(`None of ${name} falls inside the video once it is moved`);
				source = join(tempDir, `audio_${t.trackId}.synced.flac`);
				const placedMs = segments.reduce((sum, s) => sum + (s.sourceEndMs - s.sourceStartMs) * timing.map.scale, 0);
				setStep(S_ENCODE, { progress: share(0.2), detail: `Placing ${name} on the video's timeline` });
				await checked(syncedAudioArgs(flac, source, segments, timing.map.scale, info.sampleRate), `Moving ${name}`, signal, (line) => {
					const done = ffmpegProgress(line, placedMs / 1000);
					if (done !== null) setStep(S_ENCODE, { progress: share(0.2 + done * 0.3) });
				});
				rmSync(flac, { force: true });
			}
			setStep(S_ENCODE, { progress: share(timing ? 0.5 : 0.4), detail: `Encoding ${name} to Opus at ${bitrate} kbps` });
			await checked(opusencArgs(source, opus, bitrate, job.settings), `Encoding ${name}`, signal);
			rmSync(source, { force: true });
			files.set(t.trackId, opus);
			encodedCount++;
		}
		if (warnings.length) updateJob({ warning: warnings.join(". ") });
		const delayed = delays.size - cutCount;
		setStep(S_ENCODE, {
			status: "done",
			progress: 100,
			detail:
				[
					encodedCount ? `${encodedCount} encoded to Opus` : "",
					delayed ? `${delayed} copied with a delay` : "",
					cutCount ? `${cutCount} copied with a delay and ended with the video` : "",
				]
					.filter(Boolean)
					.join(", ") || "Nothing to encode",
		});

		setStep(S_MUX, { status: "active", progress: 0, detail: "Copying streams without video encoding" });
		updateJob({ status: "muxing" });
		const merged = await run(buildAudioTracksMkvmergeArgs({ outputPath: stagePath, plan, target: targetId, files, delays }), {
			signal,
			onStdoutLine: (line) => {
				const percent = mkvtoolnixProgress(line);
				if (percent !== null) setStep(S_MUX, { progress: Math.round(percent * 0.8) });
			},
		});
		checkCancelled();
		if (merged.code !== 0 && merged.code !== 1) throw new Error(`mkvmerge failed (exit ${merged.code}): ${(merged.stderr || merged.stdout).slice(-800)}`);
		if (merged.code === 1) Logger.warn(`[audio] mkvmerge completed with warnings: ${(merged.stderr || merged.stdout).slice(-500)}`);

		setStep(S_MUX, { progress: 85, detail: "Verifying the new MKV" });
		const verified = await identifyMatroska(stagePath, signal);
		checkCancelled();
		const codecs = (id: MkvIdentification, type: string) =>
			JSON.stringify((id.tracks ?? []).filter((t) => t.type === type).map((t) => t.properties.codec_id || t.codec));
		if (codecs(targetId, "video") !== codecs(verified, "video")) throw new Error("Verification failed: the video tracks changed");
		if (codecs(targetId, "subtitles") !== codecs(verified, "subtitles")) throw new Error("Verification failed: the subtitle tracks changed");
		const outAudio = (verified.tracks ?? []).filter((t) => t.type === "audio");
		if (outAudio.length !== plan.tracks.length) throw new Error(`Verification failed: expected ${plan.tracks.length} audio tracks, found ${outAudio.length}`);
		const before = durationSeconds(targetId);
		const after = durationSeconds(verified);
		if (before > 0 && Math.abs(after - before) > Math.max(2, before * 0.01))
			throw new Error(`Verification failed: the file would last ${after.toFixed(1)} s instead of ${before.toFixed(1)} s`);

		const parsed = parsePath(plan.targetPath);
		const finalPath = plan.replaceTarget ? plan.targetPath : resolveUniqueOutputPath(parsed.dir, `${parsed.name}.audio.mkv`);
		renameSync(stagePath, finalPath);
		setStep(S_MUX, { status: "done", progress: 100, detail: plan.replaceTarget ? "Video replaced after verification" : "Copy with the new audio created" });
		updateJob({
			status: "done",
			currentStage: "Complete",
			progress: 100,
			outputFilename: finalPath,
			encodedFileSize: humanSize(statSync(finalPath).size),
			finishedAt: Date.now(),
		});
		Logger.info(`[audio] Complete: ${finalPath}`);
	} catch (error: any) {
		const active = steps.find((step) => step.status === "active");
		if (active) active.status = "error";
		if (error instanceof CancelledError) {
			updateJob({ status: "cancelled", currentStage: "Cancelled", steps: [...steps] });
			throw error;
		}
		Logger.error(`[audio] ${error?.message || error}`);
		updateJob({ status: "error", currentStage: "Failed", steps: [...steps], error: error?.message || String(error) });
	} finally {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {}
		try {
			rmSync(stagePath, { force: true });
		} catch {}
	}
}
