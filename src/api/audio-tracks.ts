import type { Web } from "@rabbit-company/web";
import { basename } from "path";
import { mapPool } from "../core/concurrency";
import { Logger } from "../core/logger";
import type { AppConfig, AudioTimingFile, AudioTimingReference, AudioTimingSync } from "../core/types";
import { analyzeAudioTiming } from "../pipeline/audio-timing";
import {
	buildAudioSyncPlans,
	buildAudioTracksPlan,
	inspectAudioTracksFile,
	planAudioTracks,
	scanAudioTracks,
	type AudioTrackChoice,
} from "../pipeline/audio-tracks";
import { mkvFilesIn } from "../pipeline/release-subs";
import { addAudioTracksJob, getAllJobs } from "../queue/store";
import { resolveAllowedDirectory, resolveAllowedMkv } from "./repair";

const MAX_FILES = 500;
const CHOICES: AudioTrackChoice[] = ["auto", "copy", "encode", "remove"];

function resolveTargets(raw: { targets?: unknown; targetDir?: unknown }, config: AppConfig): string[] {
	const targets = Array.isArray(raw.targets)
		? raw.targets.map((path) => resolveAllowedMkv(path, config, "Video"))
		: mkvFilesIn(resolveAllowedDirectory(raw.targetDir, config));
	if (!targets.length) throw new Error("Choose at least one MKV");
	if (targets.length > MAX_FILES) throw new Error(`Audio tracks can be changed in at most ${MAX_FILES} files at once`);
	return [...new Set(targets)];
}

/** A choice per kind of track: copy, encode, remove, or what the settings say. */
function resolveChoices(raw: unknown): Record<string, AudioTrackChoice> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid audio choices");
	const out: Record<string, AudioTrackChoice> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
		if (key.length > 200 || !CHOICES.includes(value as AudioTrackChoice)) throw new Error("Invalid audio choice");
		out[key] = value as AudioTrackChoice;
	}
	return out;
}

/** Per kind of track, the kind of track it is lined up with. */
function resolveSync(raw: unknown): Record<string, string> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid tracks to line up");
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 200)) {
		if (key.length > 200 || typeof value !== "string" || !value || value.length > 200 || value === key) throw new Error("Invalid track to line up");
		out[key] = value;
	}
	return out;
}

function assertNotBusy(paths: string[]): void {
	const busy = getAllJobs().find((job) => paths.includes(job.inputPath) && !["done", "error", "cancelled"].includes(job.status));
	if (busy) throw new Error(`${basename(busy.inputPath)} already has an unfinished job. Finish or remove it first.`);
}

export function registerAudioTracksRoutes(app: Web, config: AppConfig): void {
	app.post("/api/audio-tracks/scan", async (c) => {
		try {
			const raw = (await c.req.json()) as { targets?: unknown; targetDir?: unknown; choices?: unknown; sync?: unknown };
			return c.json(await scanAudioTracks(resolveTargets(raw, config), config.defaults, resolveChoices(raw.choices), resolveSync(raw.sync), c.req.signal));
		} catch (error: any) {
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});

	app.post("/api/audio-tracks/jobs", async (c) => {
		try {
			const raw = (await c.req.json()) as { targets?: unknown; choices?: unknown; sync?: unknown; replaceTarget?: unknown };
			if (!Array.isArray(raw.targets)) throw new Error("Choose at least one video");
			const targets = resolveTargets(raw, config);
			const choices = resolveChoices(raw.choices);
			const sync = resolveSync(raw.sync);
			assertNotBusy(targets);
			const jobIds: string[] = [];
			let unchanged = 0;
			for (const path of targets) {
				const file = await inspectAudioTracksFile(path, config.defaults, c.req.signal);
				const plan = buildAudioTracksPlan(planAudioTracks(file, config.defaults, choices, sync), file, raw.replaceTarget !== false);
				if (plan) jobIds.push(addAudioTracksJob(plan).id);
				else unchanged++;
			}
			return c.json({ jobIds, unchanged }, 201);
		} catch (error: any) {
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});

	/** How the audio tracks of a few videos line up with their reference track, without changing them. The client sends a folder in batches. */
	app.post("/api/audio-tracks/timing", async (c) => {
		try {
			const raw = (await c.req.json()) as { paths?: unknown; reference?: { language?: unknown } };
			if (!Array.isArray(raw?.paths) || !raw.paths.length || raw.paths.length > 4) throw new Error("Choose between 1 and 4 files");
			const paths = [...new Set(raw.paths.map((path) => resolveAllowedMkv(String(path), config, "Video")))];
			const language = typeof raw.reference?.language === "string" ? raw.reference.language.trim() : "";
			if (language && !/^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i.test(language)) throw new Error("Unknown reference language");
			const reference: AudioTimingReference = language ? { language } : {};
			const files = await mapPool(paths, 2, async (path): Promise<AudioTimingFile> => {
				if (c.req.signal.aborted) return { path, tracks: [] };
				try {
					return await analyzeAudioTiming(path, config.tempDir, reference, c.req.signal);
				} catch (error: any) {
					if (!c.req.signal.aborted) Logger.warn(`[audio] Could not check the audio timing of ${basename(path)}: ${error?.message || error}`);
					return { path, tracks: [], error: error?.message || String(error) };
				}
			});
			if (c.req.signal.aborted) throw new Error("Audio timing check was cancelled");
			return c.json({ files });
		} catch (error: any) {
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});

	/** Moves chosen audio tracks as a timing check found, one job per video. Every track keeps its codec, name and flags. */
	app.post("/api/audio-tracks/sync-jobs", async (c) => {
		try {
			const raw = (await c.req.json()) as AudioTimingSync;
			if (!Array.isArray(raw?.files) || !raw.files.length || raw.files.length > MAX_FILES) throw new Error(`Choose between 1 and ${MAX_FILES} files`);
			const requested = raw.files.map((file) => ({
				path: resolveAllowedMkv(String(file?.path), config, "Video"),
				tracks: Array.isArray(file?.tracks) ? file.tracks : [],
			}));
			if (new Set(requested.map((file) => file.path)).size !== requested.length) throw new Error("Files must not contain duplicate paths");
			assertNotBusy(requested.map((file) => file.path));
			const files = [];
			for (const file of requested) files.push(await inspectAudioTracksFile(file.path, config.defaults, c.req.signal));
			const plans = buildAudioSyncPlans(files, { files: requested, replaceTarget: raw.replaceTarget !== false }, config.defaults);
			if (!plans.length) throw new Error("No track is moved");
			if (c.req.signal.aborted) throw new Error("Audio sync request was cancelled");
			return c.json({ jobIds: plans.map((plan) => addAudioTracksJob(plan).id) }, 201);
		} catch (error: any) {
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});
}
