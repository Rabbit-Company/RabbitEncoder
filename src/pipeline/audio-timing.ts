import { basename } from "path";
import { CancelledError } from "../core/process";
import type { AudioTimingFile, AudioTimingReference, AudioTimingTrack, SubtitleTimeMap } from "../core/types";
import { FRAME_RATE_SCALES } from "../subsearch/align";
import type { Interval } from "../subsearch/cues";
import { cachedAudioEnvelope, ENVELOPE_RATE } from "../sync/audio-envelope";
import { alignEnvelopes, matchAtLag, RELEASE_MATCH_MIN, toFileTimes } from "../sync/release-align";
import { normalizeLanguageCode, normalizeLanguageGroup } from "../tracks/tracks";
import { probeFile } from "./probe";
import { audioFormatLabel, audioTracksOf } from "./release-audio";
import { identifyMatroska } from "./repair";
import { MIN_COVERED_SHARE } from "./repair-timing";

const MS_PER_STEP = 1000 / ENVELOPE_RATE;
/** Dubs of one video are mixed a few frames apart, which nobody hears, so smaller shifts are left alone. */
export const MIN_AUDIO_SHIFT_MS = 100;
/** A moved track must match the reference this much better than it does now. */
export const MIN_MATCH_GAIN = 0.02;
const SCALES = FRAME_RATE_SCALES.filter((scale) => scale !== 1);

export type AudioTimingJudgement = Omit<AudioTimingTrack, "id" | "language" | "title" | "format">;

const round2 = (value: number) => Math.round(value * 100) / 100;

function moves(map: SubtitleTimeMap, removed: Interval[]): boolean {
	return map.scale !== 1 || removed.length > 0 || map.pieces.some((piece) => Math.abs(piece.offsetMs) >= MIN_AUDIO_SHIFT_MS);
}

/**
 * Compares a track with the reference by the loudness of both, which music
 * and effects shape the same in every dub. A move is only offered when the
 * tracks match and the moved track matches better than it does now. The
 * delays are where each track starts in the file.
 */
export function judgeAudioTiming(reference: Float32Array, track: Float32Array, referenceDelayMs = 0, trackDelayMs = 0): AudioTimingJudgement {
	const aligned = alignEnvelopes(reference, track, { scales: SCALES });
	const matchBefore = round2(matchAtLag(reference, track, Math.round((referenceDelayMs - trackDelayMs) / MS_PER_STEP)));
	const matchAfter = round2(aligned.confidence);
	if (aligned.confidence < RELEASE_MATCH_MIN || aligned.coveredShare < MIN_COVERED_SHARE)
		return {
			status: "unsure",
			matchBefore,
			matchAfter,
			note: `Its audio does not match the reference (${Math.round(aligned.coveredShare * 100)}% matched), so its timing cannot be judged`,
		};
	const { map, removed } = toFileTimes(aligned, referenceDelayMs, trackDelayMs);
	if (!moves(map, removed)) return { status: "synced", matchBefore, matchAfter };
	if (matchAfter - matchBefore < MIN_MATCH_GAIN)
		return { status: "unsure", map, matchBefore, matchAfter, note: "The reference suggests moving it, but it matches almost as well as it is" };
	return { status: "off", map, ...(removed.length ? { removed } : {}), matchBefore, matchAfter };
}

const languageKey = (tag: string) => normalizeLanguageGroup(normalizeLanguageCode(tag));

/** The track the others are compared with, and why when it is not the one asked for. */
export function pickTimingReference<T extends { id: number; language: string }>(
	tracks: T[],
	reference: AudioTimingReference = {},
): { track: T; note?: string } {
	if (reference.trackId !== undefined) {
		const track = tracks.find((t) => t.id === reference.trackId);
		if (!track) throw new Error(`The video no longer has audio track ${reference.trackId}`);
		return { track };
	}
	if (!reference.language) return { track: tracks[0]! };
	const wanted = languageKey(reference.language);
	const track = tracks.find((t) => languageKey(t.language) === wanted);
	return track ? { track } : { track: tracks[0]!, note: `No ${reference.language} audio track to compare with, so the first audio track was used` };
}

/**
 * How every audio track of a video lines up with its reference track. The
 * loudness of each track is read once and kept in `cacheDir`.
 */
export async function analyzeAudioTiming(path: string, cacheDir: string, reference: AudioTimingReference = {}, signal?: AbortSignal): Promise<AudioTimingFile> {
	const [identified, probe] = await Promise.all([identifyMatroska(path, signal), probeFile(path)]);
	if (signal?.aborted) throw new CancelledError();
	const audio = audioTracksOf(identified);
	if (audio.length !== probe.audioStreams.length) throw new Error(`${basename(path)}: mkvmerge and ffprobe see a different number of audio tracks`);
	if (audio.length < 2) return { path, tracks: [] };
	const picked = pickTimingReference(audio, reference);
	const order = audio.indexOf(picked.track);
	const envelope = (index: number) => cachedAudioEnvelope(path, probe.audioStreams[index]!.index, cacheDir, signal);
	const referenceEnvelope = await envelope(order);
	const tracks: AudioTimingTrack[] = [];
	for (const [index, track] of audio.entries()) {
		const base = { id: track.id, language: track.language, title: track.title, format: audioFormatLabel(track) };
		if (index === order) {
			tracks.push({ ...base, status: "reference" });
			continue;
		}
		const judged = judgeAudioTiming(referenceEnvelope, await envelope(index), probe.audioStreams[order]!.delayMs, probe.audioStreams[index]!.delayMs);
		tracks.push({ ...base, ...judged });
	}
	return { path, tracks, ...(picked.note ? { referenceNote: picked.note } : {}) };
}
