import {
	existsSync,
	readFileSync,
	writeFileSync,
	mkdirSync,
	statSync,
	statfsSync,
	unlinkSync,
	rmSync,
	symlinkSync,
	renameSync,
	linkSync,
	copyFileSync,
} from "fs";
import { join, parse as parsePath, extname, basename } from "path";
import type { Job, JobStep, AppConfig, EncodeJobOptions, SubtitleBurnMode, AudioStreamInfo, SubtitleStreamInfo } from "../core/types";
import { probeFile, getOpusBitrateForLayout, getAudioReplacementLabel, normalizeLayout } from "./probe";
import { Logger } from "../core/logger";
import {
	CancelledError,
	run,
	humanSize,
	fmtFrames,
	pct2,
	escapeXml,
	describeExitCode,
	isTimecodesVFR,
	frameRateDefaultDuration,
	medianTimecodeGap,
	countTimecodes,
	readTimecodes,
	computeFps,
} from "../core/process";
import {
	detectAudioTrackType,
	detectSubtitleTrackType,
	sortSubtitleStreams,
	analyzeSubtitleStreams,
	deduplicateSubtitleStreams,
	filterStreamsByLanguage,
	sanitizeLanguageTag,
	filterSubtitleTypes,
	isTextSubtitleCodec,
	DEFAULT_IGNORE_KEYWORD,
	filterIgnoredTracks,
} from "../tracks/tracks";
import { audioDefaults, audioTrackName, canKeepOpus, opusBitrateFor, opusencArgs, selectAudioStreams } from "../audio/audio-step";
import { planSubtitleTracks, subtitleFlagArgs } from "../tracks/subtitle-plan";
import { styleSrtAss, restyleAssDialogueFont } from "../subtitles/ass-style";
import { zlibWorthIt } from "../subtitles/zlib-probe";
import { extractUsedFonts, normalizeFontName } from "../subtitles/ass-classifier";
import { fontRegistry, buildKeptAttachmentArgs, scanMkvAttachmentFontNames, type ResolvedFace } from "../fonts/fonts";
import { detectSourceTag, detectReleaseGroup, getResolutionTag, extractBaseTitle, inferSourceFromStream } from "../core/naming";
import pkg from "../../package.json";
import { buildPrepareFilterConfig, detectPictureGeometry } from "../video/filters";
import { planCfrNormalization, buildCfrFilter } from "../video/cfr-normalize";
import { ffmpegProgress, mkvtoolnixProgress, passEtaTimer, preparePhaseProgress } from "./prepare-progress";
import { shouldStageSource } from "./source-staging";
import { FFV1_ENCODE_ARGS, autoThresholdsFor, runAnalysisPass, runSegmentedAutoDenoiseGpu, type DenoisePlan } from "../video/auto-denoise";
import { assertAvdDeviceUsable, runAvdPass, runSegmentedAutoDenoiseAvd } from "../video/avd";
import { formatVsProgressDetail, runVsPass, vsRegistry } from "../video/vs-filters";
import { applyColorMetadata, svtColorParamsFromProbe } from "../video/color-metadata";
import { combineCumulativeCode } from "../settings/settings-code";
import { decodePriorSettings, discOriginTagLines } from "../core/mkv-tags";
import { cpus } from "os";
import { getEncoder } from "../core/encoders";
import { createFaceMaterializer } from "../fonts/inject";
import { buildRabbitFaces, rabbitFaceArgs } from "../fonts/rabbit-faces";
import { DEFAULT_STYLE_APPEARANCE } from "../subtitles/subtitle-style";
import { runTranslateStep, orderOutputSubtitles, describeAddedSubtitles, type TranslatedTrack } from "../translate/translate-step";
import { subtitleDownloadEnabled } from "../subsearch/auto";
import { ocrEnabled } from "../ocr/ocr";
import { finishAddedTracks, readKeptFonts, type KeptFont } from "../subtitles/added-tracks";
import { readInputFonts } from "./repair-fonts";
import { seriesNotesDir } from "../translate/series-notes";
import { finalizeOutput, fitFilename, formatTransferDetail, moveFileWithProgress, stageFileWithProgress } from "./output";
import { computeDisplayDimensions, isPlausibleDar, resolveSourceSar } from "../video/aspect";
import { writeEncoderFilmGrainTable } from "../video/film-grain-table";
import { grainIso, isoResolution, syntheticGrainActive, syntheticGrainMode } from "../core/film-grain-iso";
import {
	ensureFilmGrainTable,
	generateSyntheticFilmGrainTable,
	measureFilmGrain,
	needsFilmGrainTable,
	regrainErrorText,
	runRegrain,
} from "../video/film-grain-generator";
import { decodedFrameSize, type FilmGrainCrop } from "../video/film-grain-crop";
import { runRabbitBoost, type BoostStage } from "../boost/rabbit-boost";
import { TelemetryRecorder } from "./telemetry";
import { formatFilmGrainProgress } from "../video/film-grain-progress";
import {
	applyArgs as hdr10PlusApplyArgs,
	describeMeasurement,
	measureHdr10Plus,
	retoneErrorText,
	runRetone,
	type Hdr10PlusMeasurement,
} from "../video/hdr10plus";

export { CancelledError } from "../core/process";

const S_STAGE = 0;
const S_PROBE = 1;
const S_READ = 2;
const S_PREPARE = 3;
const S_FAST = 4;
const S_METRICS = 5;
const S_SCENES = 6;
const S_ZONES = 7;
const S_FINAL = 8;
const S_AUDIO = 9;
const S_TRANSLATE = 10;
const S_SUBS = 11;
const S_MUX = 12;
const S_WRITE = 13;

const READ_TIMECODES_END = 35;
const PREPARE_CFR_END = 10;
const PREPARE_VS_END = 30;
const PREPARE_WORK_START = 40;

function makeSteps(): JobStep[] {
	return [
		{ label: "Download Source", status: "pending", progress: 0 },
		{ label: "Analyze", status: "pending", progress: 0 },
		{ label: "Read Source", status: "pending", progress: 0 },
		{ label: "Prepare", status: "pending", progress: 0 },
		{ label: "Fast Pass", status: "pending", progress: 0 },
		{ label: "Metrics", status: "pending", progress: 0 },
		{ label: "Scenes", status: "pending", progress: 0 },
		{ label: "Zones", status: "pending", progress: 0 },
		{ label: "Final Encode", status: "pending", progress: 0 },
		{ label: "Audio", status: "pending", progress: 0 },
		{ label: "Translate", status: "pending", progress: 0 },
		{ label: "Subtitles", status: "pending", progress: 0 },
		{ label: "Mux", status: "pending", progress: 0 },
		{ label: "Write Output", status: "pending", progress: 0 },
	];
}

const stripAnsiAndControls = (s: string) =>
	s
		// CSI sequences: ESC [ ... command
		.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
		// OSC sequences: ESC ] ... BEL or ST
		.replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
		// Other ESC sequences
		.replace(/\x1B[@-_][0-?]*[ -/]*[@-~]/g, "")
		// Remaining non-printing controls except \r and \n
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");

function fmtFramesWithFps(current: number, total: number, startedAt: number | undefined, estVideoSize?: string, estTotalSize?: string): string {
	const base = fmtFrames(current, total);
	const fps = computeFps(current, startedAt);
	const fpsStr = fps ? ` (${fps} fps)` : "";
	const estStr = estVideoSize && estTotalSize ? ` (Video: ~${estVideoSize}, Total: ~${estTotalSize})` : "";
	return `${base}${fpsStr}${estStr}`;
}

/** Burn mode for the first subtitle of a file: libass for text, overlay for bitmap. */
function burnModeForFirstSub(streams: { codec: string }[] | undefined): SubtitleBurnMode {
	const first = streams?.[0];
	if (!first) return "none";
	return isTextSubtitleCodec(first.codec) ? "text" : "bitmap";
}

interface AssMaterializeResult {
	ok: boolean;
	empty: boolean;
	detail: string;
}

/**
 * Materialize one ASS/SSA subtitle as a plain .ass file for style/font
 * inspection. The normal FFmpeg demux path is fast, but some Matroska ASS
 * tracks fail that second remux even though the track itself is valid. Fall
 * back to mkvextract against the already-isolated one-track MKV before giving
 * up and disabling unused-font cleanup for safety.
 */
async function materializeAssForInspection(
	sourcePath: string,
	sourceStreamIndex: number,
	isolatedTrackPath: string,
	outPath: string,
	signal?: AbortSignal,
): Promise<AssMaterializeResult> {
	const usable = (): boolean => {
		try {
			return existsSync(outPath) && statSync(outPath).size > 0;
		} catch {
			return false;
		}
	};

	const resetOutput = () => {
		try {
			unlinkSync(outPath);
		} catch {}
	};

	const errors: string[] = [];

	// First try the original source directly. This avoids depending on the
	// intermediate one-track MKV when its subtitle metadata is unusual.
	resetOutput();
	const direct = await run(
		[
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-i",
			sourcePath,
			"-map",
			`0:${sourceStreamIndex}`,
			"-c:s",
			"copy",
			"-vn",
			"-an",
			"-map_chapters",
			"-1",
			"-map_metadata",
			"-1",
			outPath,
		],
		{ signal },
	);
	if ((direct.code === 0 || direct.code === 1) && usable()) {
		return { ok: true, empty: false, detail: "" };
	}
	errors.push(`direct ffmpeg: ${direct.stderr || direct.stdout || `exit ${direct.code}`}`);

	// Then try FFmpeg against the isolated subtitle MKV.
	resetOutput();
	const isolated = await run(
		[
			"ffmpeg",
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-i",
			isolatedTrackPath,
			"-map",
			"0:s:0",
			"-c:s",
			"copy",
			"-vn",
			"-an",
			"-map_chapters",
			"-1",
			"-map_metadata",
			"-1",
			outPath,
		],
		{ signal },
	);
	if ((isolated.code === 0 || isolated.code === 1) && usable()) {
		return { ok: true, empty: false, detail: "" };
	}
	errors.push(`isolated ffmpeg: ${isolated.stderr || isolated.stdout || `exit ${isolated.code}`}`);

	// mkvextract preserves the ASS codec-private header and packets verbatim.
	// Query the isolated file instead of assuming its Matroska track id is 0.
	resetOutput();
	const identify = await run(["mkvmerge", "-J", isolatedTrackPath], { signal });
	if (identify.code === 0) {
		try {
			const json = JSON.parse(identify.stdout) as { tracks?: Array<{ id?: number; type?: string }> };
			const subtitleTrack = json.tracks?.find((track) => track.type === "subtitles" && Number.isInteger(track.id));
			if (subtitleTrack?.id !== undefined) {
				const extracted = await run(["mkvextract", isolatedTrackPath, "tracks", `${subtitleTrack.id}:${outPath}`], { signal });
				if ((extracted.code === 0 || extracted.code === 1) && usable()) {
					return { ok: true, empty: false, detail: "" };
				}
				errors.push(`mkvextract: ${extracted.stderr || extracted.stdout || `exit ${extracted.code}`}`);
			} else {
				errors.push("mkvextract: isolated file contains no identifiable subtitle track");
			}
		} catch (err) {
			errors.push(`mkvmerge JSON: ${err instanceof Error ? err.message : String(err)}`);
		}
	} else {
		errors.push(`mkvmerge identify: ${identify.stderr || identify.stdout || `exit ${identify.code}`}`);
	}

	// A short preview clip can legitimately contain an ASS stream with zero
	// packets. Such a track cannot render anything in this output and therefore
	// contributes no used fonts. Do not disable cleanup for the whole mux.
	const packetProbe = await run(
		[
			"ffprobe",
			"-v",
			"error",
			"-select_streams",
			"s:0",
			"-count_packets",
			"-show_entries",
			"stream=nb_read_packets",
			"-of",
			"default=noprint_wrappers=1:nokey=1",
			isolatedTrackPath,
		],
		{ signal },
	);
	if (packetProbe.code === 0) {
		const count = Number(packetProbe.stdout.trim());
		if (Number.isFinite(count) && count === 0) {
			resetOutput();
			return { ok: false, empty: true, detail: "track contains no subtitle packets" };
		}
	}

	resetOutput();
	return { ok: false, empty: false, detail: errors.map((e) => e.slice(-300)).join(" | ") };
}

/** Number of video frames in a container, counted from packets (no decode). */
async function probeVideoFrameCount(path: string, signal?: AbortSignal): Promise<number | null> {
	const res = await run(
		[
			"ffprobe",
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-count_packets",
			"-show_entries",
			"stream=nb_read_packets",
			"-of",
			"default=noprint_wrappers=1:nokey=1",
			path,
		],
		{ signal },
	);
	if (res.code !== 0) return null;
	const count = Number(res.stdout.trim());
	return Number.isInteger(count) && count > 0 ? count : null;
}

/**
 * Ground-truth dimensions of the encoded video. Must be measured, not derived:
 * crop, downscale, and VapourSynth passes can all change the frame, and only
 * the finished file knows the result.
 */
async function probeVideoDimensions(path: string, signal?: AbortSignal): Promise<{ width: number; height: number } | null> {
	const res = await run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", path], { signal });
	if (res.code !== 0) return null;
	try {
		const s = JSON.parse(res.stdout)?.streams?.[0];
		if (s?.width > 0 && s?.height > 0) return { width: s.width, height: s.height };
	} catch {}
	return null;
}

export async function encodeJob(
	job: Job,
	config: AppConfig,
	updateJob: (partial: Partial<Job>) => void,
	signal?: AbortSignal,
	opts: EncodeJobOptions = {},
): Promise<void> {
	const previewMode = opts.mode === "preview" || !!opts.preview;
	const sink = opts.preview ?? null;
	const tempDir = join(config.tempDir, job.id);
	mkdirSync(tempDir, { recursive: true });
	let sourcePath = job.inputPath;
	// A preview clip never measures a table itself: the preview does that on the full video first.
	const generateFilmGrain = !previewMode && needsFilmGrainTable(job);
	// A table from the original or a path always wins. Otherwise the grain Rabbit's own
	// denoiser removes is measured after Prepare, and synthetic grain fills in when neither applies.
	const ownFilmGrain =
		job.settings.videoEncode === "av1" && job.settings.subtitleProcessing !== "translate" && !generateFilmGrain && !job.settings.filmGrainTablePath?.trim();
	const restoreFilmGrain = ownFilmGrain && job.settings.filmGrainRestore === true && job.settings.denoise !== "off";
	// Without a denoise the encode is the clean side, so the grain the encoder smoothed away is measured after it.
	const restoreFromEncode = ownFilmGrain && job.settings.filmGrainRestore === true && job.settings.denoise === "off";
	const syntheticGrain = ownFilmGrain && syntheticGrainActive(job.settings);
	if (
		(generateFilmGrain || job.settings.filmGrainTablePath?.trim() || restoreFilmGrain || restoreFromEncode || syntheticGrain) &&
		job.settings.videoEncode !== "off" &&
		/--(?:photon-noise|film-grain|fgs-table)(?:\s|=|$)/.test(job.settings.customEncoderParams || "")
	)
		throw new Error("Remove --photon-noise, --film-grain, or --fgs-table from custom encoder parameters when using a film grain table");

	const stem = parsePath(job.filename).name;
	const releaseGroup = detectReleaseGroup(stem);
	const baseTitle = job.outputTitle?.trim() || extractBaseTitle(stem);

	const steps = makeSteps();
	// Shown only on jobs that measure their own table: after Analyze for an original, after Prepare for Rabbit's own denoise,
	// after the final encode when the encode itself is measured.
	const filmGrainStep: JobStep | null =
		generateFilmGrain || restoreFilmGrain || restoreFromEncode ? { label: "Film Grain", status: "pending", progress: 0 } : null;
	const filmGrainStepAt = restoreFilmGrain ? S_PREPARE + 1 : restoreFromEncode ? S_FINAL + 1 : S_READ;
	// Shown once the probe finds a PQ source, right after Prepare and the Film Grain step that follows it.
	let hdr10PlusStep: JobStep | null = null;
	const shownSteps = (): JobStep[] => {
		const shown = filmGrainStep ? [...steps.slice(0, filmGrainStepAt), filmGrainStep, ...steps.slice(filmGrainStepAt)] : [...steps];
		if (hdr10PlusStep) shown.splice(shown.indexOf(restoreFilmGrain && filmGrainStep ? filmGrainStep : steps[S_PREPARE]!) + 1, 0, hdr10PlusStep);
		return shown;
	};

	function setStep(target: number | JobStep, partial: Partial<JobStep>) {
		const step = typeof target === "number" ? steps[target]! : target;

		if (partial.status === "active" && step.status !== "active") {
			step.startedAt = Date.now();
			step.finishedAt = undefined;
		}

		if ((partial.status === "done" || partial.status === "error") && step.status !== "done" && step.status !== "error") {
			step.finishedAt = Date.now();

			if (!step.startedAt) {
				step.startedAt = step.finishedAt;
			}
		}

		if (!("etaMs" in partial) && ("progress" in partial || partial.status)) {
			step.etaMs = undefined;
			step.etaAt = undefined;
		}
		Object.assign(step, partial);
		const shown = shownSteps();
		const overall = shown.reduce((sum, s) => sum + s.progress, 0) / shown.length;
		const activeStep = shown.find((s) => s.status === "active");

		updateJob({
			steps: shown,
			progress: Math.round(overall * 100) / 100,
			currentStage: activeStep?.label || job.currentStage,
		});
	}

	function checkCancelled() {
		if (signal?.aborted) throw new CancelledError();
	}

	try {
		checkCancelled();
		setStep(S_STAGE, { status: "active", progress: 0, detail: "Checking source location" });
		updateJob({ status: "staging_source" });
		const sourceFilesystem = statfsSync(job.inputPath).type;
		const tempFilesystem = statfsSync(tempDir).type;
		if (!previewMode && shouldStageSource(sourceFilesystem, tempFilesystem)) {
			const sourceSize = statSync(job.inputPath).size;
			const tempStats = statfsSync(tempDir);
			const freeBytes = tempStats.bavail * tempStats.bsize;
			if (freeBytes < sourceSize + 512 * 1024 * 1024) {
				Logger.warn(`[source] Skipping local source copy because the temp folder has only ${humanSize(freeBytes)} free for a ${humanSize(sourceSize)} file`);
				setStep(S_STAGE, { status: "done", progress: 100, detail: "Using network source because temp space is low" });
			} else {
				const stagedSource = join(tempDir, `source${extname(job.inputPath)}`);
				await stageFileWithProgress(job.inputPath, stagedSource, signal, (copied, total, finished, bytesPerSecond) => {
					setStep(S_STAGE, {
						progress: finished ? 100 : total > 0 ? Math.min(99, (copied / total) * 100) : 0,
						detail: formatTransferDetail("Downloading source", copied, total, bytesPerSecond),
					});
				});
				sourcePath = stagedSource;
				setStep(S_STAGE, { status: "done", progress: 100, detail: "Source copied to local temp storage" });
			}
		} else {
			setStep(S_STAGE, { status: "done", progress: 100, detail: previewMode ? "Preview source is local" : "Source used directly" });
		}

		// Probe
		checkCancelled();
		setStep(S_PROBE, { status: "active", progress: 0 });
		updateJob({ status: "probing" });

		const probe = await probeFile(sourcePath);
		probe.filename = job.filename;
		updateJob({ probe });

		// A disc remux has no source in its name, so it is Bluray by what it is.
		let sourceTag = job.sourceLabel === "BDMV" ? "Bluray" : detectSourceTag(stem);
		if (sourceTag === "Bluray") {
			const inferred = inferSourceFromStream(probe.videoCodec, probe.width, probe.height);
			if (inferred) {
				sourceTag = inferred;
				Logger.info(`[probe] Inferred source from stream: ${inferred} (${probe.videoCodec}, ${probe.width}x${probe.height})`);
			}
		}

		// HDR10+ needs PQ, and only an AV1 encode can carry it.
		if (job.settings.hdr10Plus !== false && job.settings.videoEncode === "av1" && probe.isHDR) {
			hdr10PlusStep = { label: "HDR10+", status: "pending", progress: 0 };
		}
		setStep(S_PROBE, { status: "done", progress: 100 });

		// Film grain table. regrain uses every core, so it runs here and not beside another job.
		if (filmGrainStep && generateFilmGrain) {
			checkCancelled();
			setStep(filmGrainStep, { status: "active", progress: 0, detail: "Measuring film grain" });
			await ensureFilmGrainTable({ ...job, inputPath: sourcePath }, config, signal, (progress) => {
				setStep(filmGrainStep, { progress: progress.percent ?? 0, detail: formatFilmGrainProgress(progress) });
			});
			checkCancelled();
			setStep(filmGrainStep, { status: "done", progress: 100 });
		}
		let filmGrainTablePath = job.settings.videoEncode !== "off" ? job.settings.filmGrainTablePath?.trim() : "";
		if (filmGrainTablePath) {
			if (!existsSync(filmGrainTablePath) || statSync(filmGrainTablePath).size === 0)
				throw new Error(`Film grain table is missing or empty: ${filmGrainTablePath}`);
			// A table without entries means the denoiser removed no measurable grain, so there is nothing to add.
			if (writeEncoderFilmGrainTable(filmGrainTablePath, join(tempDir, "film-grain.tbl"), opts.clipStartSeconds) === 0) filmGrainTablePath = "";
		}
		if (syntheticGrain) {
			checkCancelled();
			const syntheticTable = join(tempDir, "film-grain-synthetic.tbl");
			const shape = { size: job.settings.filmGrainSyntheticSize ?? "medium", chroma: job.settings.filmGrainSyntheticChroma ?? 0 };
			// ISO noise is for the frame the encode will have: Prepare scales video taller than 1080p to 1080p.
			const scale = job.settings.downscale && probe.height > 1080 ? 1080 / probe.height : 1;
			const segments = await generateSyntheticFilmGrainTable(
				syntheticTable,
				syntheticGrainMode(job.settings) === "iso"
					? {
							...shape,
							iso: grainIso(job.settings.filmGrainSyntheticIso ?? 0),
							resolution: isoResolution(Math.round(probe.width * scale), Math.round(probe.height * scale)),
						}
					: { ...shape, strength: job.settings.filmGrainSyntheticStrength ?? 0 },
				signal,
			);
			if (segments > 0 && writeEncoderFilmGrainTable(syntheticTable, join(tempDir, "film-grain.tbl")) > 0) filmGrainTablePath = syntheticTable;
		}

		// Read the source into the local working directory.
		checkCancelled();
		setStep(S_READ, { status: "active", progress: 0, detail: "Reading video timestamps" });

		const preparedVideo = join(tempDir, "source_video.mkv");
		const timecodesFile = join(tempDir, "timecodes_v2.txt");
		const lastStepUpdate = new Map<number, number>();
		const reportStep = (step: number, progress: number, detail: string) => {
			const now = Date.now();
			if (now - (lastStepUpdate.get(step) ?? 0) < 500) return;
			lastStepUpdate.set(step, now);
			setStep(step, { progress, detail });
		};

		const tcRes = await run(["mkvextract", "--gui-mode", sourcePath, "timestamps_v2", `${probe.videoStreamIndex}:${timecodesFile}`], {
			signal,
			onStdoutLine: (line) => {
				const percent = mkvtoolnixProgress(line);
				if (percent !== null) reportStep(S_READ, preparePhaseProgress(0, READ_TIMECODES_END, percent / 100), `Reading video timestamps: ${percent}%`);
			},
		});
		if (tcRes.code !== 0) {
			Logger.warn(`[prepare] Timecodes extraction failed, will use default timing: ${tcRes.stderr || tcRes.stdout}`);
		}
		checkCancelled();
		setStep(S_READ, { progress: READ_TIMECODES_END, detail: "Copying video stream" });

		const extractRes = await run(
			[
				"ffmpeg",
				"-nostdin",
				"-hide_banner",
				"-loglevel",
				"error",
				"-nostats",
				"-stats_period",
				"1",
				"-progress",
				"pipe:1",
				"-y",
				"-i",
				sourcePath,
				"-map",
				`0:v:0`,
				"-c:v",
				"copy",
				"-an",
				"-sn",
				preparedVideo,
			],
			{
				signal,
				onStdoutLine: (line) => {
					const fraction = ffmpegProgress(line, probe.duration);
					if (fraction !== null)
						reportStep(S_READ, preparePhaseProgress(READ_TIMECODES_END, 100, fraction), `Copying video stream: ${Math.round(fraction * 100)}%`);
				},
			},
		);

		checkCancelled();
		if (extractRes.code !== 0) {
			throw new Error(`Failed to extract video stream: ${extractRes.stderr || extractRes.stdout}`);
		}
		setStep(S_READ, { status: "done", progress: 100, detail: "Video stream copied" });
		setStep(S_PREPARE, { status: "active", progress: 0, detail: "Checking frame timing" });

		// A source that is CFR apart from a few dropped frames gets those gaps
		// filled with duplicates here, so every later stage sees a plain CFR file.
		let cfrNormalized = false;
		if (job.settings.videoEncode !== "off" && existsSync(timecodesFile) && isTimecodesVFR(timecodesFile)) {
			const sourceFrames = await probeVideoFrameCount(preparedVideo, signal);
			const plan = sourceFrames === null ? null : planCfrNormalization(readTimecodes(timecodesFile), sourceFrames, probe.videoFrameRate);

			if (plan) {
				checkCancelled();
				const missing = plan.totalFrames - plan.sourceFrames;
				Logger.info(`[prepare] Source is ${plan.fpsNum}/${plan.fpsDen} fps with ${missing} dropped frame(s). Filling gaps for a constant frame rate.`);
				setStep(S_PREPARE, { detail: `Filling ${missing} dropped frame(s)` });

				const cfrVideo = join(tempDir, "source_video_cfr.mkv");
				const cfrRes = await run(
					[
						"ffmpeg",
						"-nostdin",
						"-y",
						"-v",
						"error",
						"-nostats",
						"-stats_period",
						"1",
						"-progress",
						"pipe:1",
						"-i",
						preparedVideo,
						"-vf",
						buildCfrFilter(plan),
						...FFV1_ENCODE_ARGS,
						"-an",
						"-sn",
						cfrVideo,
					],
					{
						signal,
						onStdoutLine: (line) => {
							const fraction = ffmpegProgress(line, probe.duration);
							if (fraction !== null)
								reportStep(S_PREPARE, preparePhaseProgress(0, PREPARE_CFR_END, fraction), `Filling dropped frames: ${Math.round(fraction * 100)}%`);
						},
					},
				);
				checkCancelled();
				const cfrFrames = cfrRes.code === 0 ? await probeVideoFrameCount(cfrVideo, signal) : null;

				if (cfrFrames === plan.totalFrames) {
					unlinkSync(preparedVideo);
					renameSync(cfrVideo, preparedVideo);
					cfrNormalized = true;
				} else {
					const reason = cfrRes.code !== 0 ? (cfrRes.stderr || cfrRes.stdout).trim().slice(-300) : `expected ${plan.totalFrames} frames, got ${cfrFrames}`;
					Logger.warn(`[prepare] Could not fill dropped frames, keeping variable frame rate: ${reason}`);
					try {
						unlinkSync(cfrVideo);
					} catch {}
				}
			}
		}
		setStep(S_PREPARE, { progress: PREPARE_CFR_END, detail: "Preparing video filters" });

		if (sink) {
			// Preview: source comparison still (raw clip, first subtitle burned in).
			await sink.capture(sourcePath, "source.png", burnModeForFirstSub(probe.subtitleStreams));
		}

		// VapourSynth filter chain
		const activeVsEntries = (job.settings.vsFilters ?? []).filter((e) => e.level !== "off");

		if (activeVsEntries.length > 0) {
			const totalFrames = Math.round(probe.duration * probe.videoStreamFps);
			let currentInput = preparedVideo;
			const vsPassTimer = passEtaTimer();

			for (let i = 0; i < activeVsEntries.length; i++) {
				checkCancelled();
				const entry = activeVsEntries[i]!;
				const manifest = vsRegistry.get(entry.presetId);
				if (!manifest) {
					Logger.warn(`[prepare] Skipping unknown VS preset: ${entry.presetId}`);
					continue;
				}

				const outPath = join(tempDir, `vs_${i}_${manifest.bareId}.mkv`);
				const label = `${manifest.name} (${entry.level})`;
				const passBaseProgress = PREPARE_CFR_END + (i / activeVsEntries.length) * (PREPARE_VS_END - PREPARE_CFR_END);
				const passShare = (PREPARE_VS_END - PREPARE_CFR_END) / activeVsEntries.length;

				setStep(S_PREPARE, { progress: passBaseProgress, detail: `${label}: ${fmtFrames(0, totalFrames)}` });
				Logger.info(`[prepare] VS pass ${i + 1}/${activeVsEntries.length}: ${manifest.id} level=${entry.level}`);

				await runVsPass({
					manifest,
					entry,
					inputPath: currentInput,
					outputPath: outPath,
					totalFrames,
					signal,
					onProgress: (current, fps) => {
						const passFrac = totalFrames > 0 ? Math.min(1, current / totalFrames) : 0;
						setStep(S_PREPARE, {
							progress: passBaseProgress + passShare * passFrac,
							detail: formatVsProgressDetail(manifest.name, entry.level, current, totalFrames, fps),
							...vsPassTimer(i, passFrac, activeVsEntries.length - i - 1),
						});
					},
				});

				if (currentInput !== preparedVideo) {
					try {
						unlinkSync(currentInput);
					} catch {}
				}
				currentInput = outPath;
				if (sink) await sink.capture(outPath, `vs_${i}.png`, "none");
			}

			if (currentInput !== preparedVideo) {
				try {
					unlinkSync(preparedVideo);
				} catch {}
				renameSync(currentInput, preparedVideo);
			}

			Logger.info(`[prepare] VapourSynth chain complete (${activeVsEntries.length} pass(es))`);
		}
		setStep(S_PREPARE, { progress: PREPARE_VS_END, detail: "Planning video filters" });

		// Prepare filter pass (downscale + deband + denoise)
		let autoPlan: DenoisePlan | null = null;
		if (job.settings.denoise === "auto") {
			checkCancelled();
			setStep(S_PREPARE, { progress: 32, detail: "Analyzing noise" });
			try {
				const metric = job.settings.autoDenoiseMetric;
				const thresholds = autoThresholdsFor(job.settings);
				// The analysis fills the step from 32 to 35 per cent, and says what it is doing.
				autoPlan = await runAnalysisPass(preparedVideo, tempDir, probe.duration, metric, thresholds, signal, (fraction, detail) => {
					setStep(S_PREPARE, { progress: 32 + 3 * fraction, detail: `Analyzing noise: ${detail}` });
				});
			} catch (err) {
				if (err instanceof CancelledError) throw err;
				Logger.warn(`[auto-denoise] Analysis failed, proceeding without denoise: ${err instanceof Error ? err.message : err}`);
				autoPlan = null;
			}
			updateJob({ autoDenoisePlan: autoPlan });
		}

		setStep(S_PREPARE, { progress: 35, detail: "Checking crop and filter settings" });
		const picture = await detectPictureGeometry({
			inputPath: sourcePath,
			crop: job.settings.crop,
			cropLimit: job.settings.cropLimit,
			sourceWidth: decodedFrameSize(probe).width,
			sourceHeight: decodedFrameSize(probe).height,
			sourceSar: resolveSourceSar(probe),
			sourceTag,
		});
		const prepareFilter = await buildPrepareFilterConfig({
			cropRect: picture.cropRect,
			downscale: job.settings.downscale,
			sourceHeight: decodedFrameSize(probe).height,
			denoise: job.settings.denoise,
			denoiseEngine: job.settings.denoiseEngine,
			denoiseBackend: job.settings.denoiseBackend,
			avdParams: job.settings.avdParams,
			avdDevice: job.settings.avdDevice,
			deband: job.settings.deband,
			gpuDevice: job.settings.gpuDevice,
			nlmeansParams: job.settings.nlmeansParams,
			gradfunParams: job.settings.gradfunParams,
			autoPlan,
			totalDuration: probe.duration,
		});
		if (sink && prepareFilter?.cropRect) sink.crop = { ...prepareFilter.cropRect };
		if (!previewMode) updateJob({ cropRect: prepareFilter?.cropRect ? { ...prepareFilter.cropRect } : undefined });

		// av-denoise has no CPU fallback, so stop here rather than after the filter pass. rabbit-denoise
		// falls back to the CPU unless it is set to the GPU only, and the note says so.
		if (prepareFilter?.deferredAvd) {
			setStep(S_PREPARE, { progress: 38, detail: "Checking denoiser device" });
			const { engine, device, params } = prepareFilter.deferredAvd;
			const deviceNote = await assertAvdDeviceUsable(engine, device, params);
			if (deviceNote) Logger.warn(`[prepare] ${deviceNote}`);
		}
		setStep(S_PREPARE, { progress: PREPARE_WORK_START, detail: "Preparing video passes" });

		// The grain Rabbit's denoiser removes is measured against the video as it is right before the denoise,
		// with the same crop and downscale. Every later stage replaces preparedVideo with a new file, so a
		// hard link keeps this version without a copy. A downscale has no crop regrain can follow, so it gets its own pass.
		let grainReference: { path: string; crop?: FilmGrainCrop } | null = null;
		const denoisesHere =
			!!prepareFilter && (prepareFilter.steps.some((step) => step.kind === "denoise") || !!prepareFilter.deferredAutoDenoise || !!prepareFilter.deferredAvd);
		const geometry = prepareFilter?.steps.filter((step) => step.kind === "crop" || step.kind === "downscale") ?? [];
		const needsGrainReferenceScale = restoreFilmGrain && denoisesHere && geometry.some((step) => step.kind === "downscale");
		// Segmented stages need the FFV1 file from this pass for accurate cuts.
		const needsFilterPass = !!prepareFilter && (!!prepareFilter.filter || !!prepareFilter.deferredAutoDenoise || !!prepareFilter.deferredAvd?.plan);
		const hasAvdPass = !!(prepareFilter?.deferredAvd?.plan || prepareFilter?.deferredAvd?.level);
		const workPassCount = Number(needsGrainReferenceScale) + Number(needsFilterPass) + Number(!!prepareFilter?.deferredAutoDenoise) + Number(hasAvdPass);
		let workPassIndex = 0;
		const workPassTimer = passEtaTimer();
		const workProgress = (fraction: number, detail: string) => {
			const start = preparePhaseProgress(PREPARE_WORK_START, 99, workPassIndex / Math.max(1, workPassCount));
			const end = preparePhaseProgress(PREPARE_WORK_START, 99, (workPassIndex + 1) / Math.max(1, workPassCount));
			const eta = workPassTimer(workPassIndex, fraction, Math.max(0, workPassCount - workPassIndex - 1));
			setStep(S_PREPARE, { progress: preparePhaseProgress(start, end, fraction), detail, ...eta });
		};
		const completeWorkPass = (detail: string) => {
			workProgress(1, detail);
			workPassIndex++;
		};
		if (restoreFilmGrain && denoisesHere) {
			checkCancelled();
			const referencePath = join(tempDir, "source_video_grain_reference.mkv");
			rmSync(referencePath, { force: true });
			if (needsGrainReferenceScale) {
				workProgress(0, "Scaling the film grain reference");
				const refRes = await run(
					[
						"ffmpeg",
						"-nostdin",
						"-y",
						"-v",
						"error",
						"-nostats",
						"-stats_period",
						"1",
						"-progress",
						"pipe:1",
						"-i",
						preparedVideo,
						"-vf",
						geometry.map((step) => step.filter).join(","),
						...FFV1_ENCODE_ARGS,
						"-an",
						"-sn",
						referencePath,
					],
					{
						signal,
						onStdoutLine: (line) => {
							const fraction = ffmpegProgress(line, probe.duration);
							if (fraction !== null) workProgress(fraction, `Scaling film grain reference: ${Math.round(fraction * 100)}%`);
						},
					},
				);
				checkCancelled();
				if (refRes.code !== 0) throw new Error(`Film grain reference failed: ${(refRes.stderr || refRes.stdout).trim().slice(-500)}`);
				grainReference = { path: referencePath };
				completeWorkPass("Film grain reference ready");
			} else {
				try {
					linkSync(preparedVideo, referencePath);
				} catch {
					copyFileSync(preparedVideo, referencePath);
				}
				grainReference = { path: referencePath, crop: prepareFilter!.cropRect };
			}
		}

		if (prepareFilter && needsFilterPass) {
			checkCancelled();

			const totalFrames = Math.round(probe.duration * probe.videoStreamFps);
			// Without crop, downscale or deband this pass only writes the lossless copy that auto denoise cuts its scenes from.
			const filterLabel = prepareFilter.label || "Making a lossless copy to denoise scene by scene";
			workProgress(0, `${filterLabel}: ${fmtFrames(0, totalFrames)}`);
			Logger.debug(`[prepare] Applying filters: ${prepareFilter.filter} (${totalFrames} frames)`);

			const filteredVideo = join(tempDir, "source_video_filtered.mkv");
			const filterStartedAt = Date.now();

			const filterArgs = ["ffmpeg", "-y", ...prepareFilter.preInputArgs, "-i", preparedVideo];
			if (prepareFilter.filter) {
				filterArgs.push("-vf", prepareFilter.filter);
			}
			filterArgs.push(...FFV1_ENCODE_ARGS, "-an", "-sn", filteredVideo);

			const filterProc = Bun.spawn(filterArgs, {
				stdout: "pipe",
				stderr: "pipe",
			});

			const onAbortFilter = () => {
				try {
					filterProc.kill("SIGTERM");
				} catch {}
				setTimeout(() => {
					try {
						filterProc.kill("SIGKILL");
					} catch {}
				}, 3000);
			};
			signal?.addEventListener("abort", onAbortFilter, { once: true });

			const stderrTask = (async () => {
				if (!filterProc.stderr) return "";

				try {
					const reader = filterProc.stderr.getReader();
					const decoder = new TextDecoder();
					let buffer = "";
					let lastUpdate = 0;
					const errLines: string[] = [];

					while (true) {
						try {
							const { done, value } = await reader.read();
							if (done) break;
							buffer += decoder.decode(value, { stream: true });
							const parts = buffer.split(/[\r\n]/);
							buffer = parts.pop() || "";

							for (const part of parts) {
								const frameMatch = part.match(/frame=\s*(\d+)/);
								if (frameMatch && totalFrames > 0) {
									const current = parseInt(frameMatch[1]!);
									const now = Date.now();
									if (now - lastUpdate >= 1000) {
										lastUpdate = now;
										const fps = computeFps(current, filterStartedAt);
										const fpsStr = fps ? ` (${fps} fps)` : "";
										workProgress(current / totalFrames, `${filterLabel}: ${fmtFrames(current, totalFrames)}${fpsStr}`);
									}
								} else if (part.trim()) {
									errLines.push(part);
									if (errLines.length > 200) errLines.shift();
								}
							}
						} catch {
							break;
						}
					}

					buffer += decoder.decode();
					if (buffer.trim()) errLines.push(buffer);
					return errLines.join("\n");
				} catch {}
			})();

			const stdoutTask = new Response(filterProc.stdout).text();

			const [filterCode, stderrTail] = await Promise.all([filterProc.exited, stderrTask, stdoutTask]);
			signal?.removeEventListener("abort", onAbortFilter);
			checkCancelled();

			if (filterCode !== 0) {
				throw new Error(`Prepare filter failed (exit ${filterCode}): ${stderrTail?.trim().slice(-500)}`);
			}

			unlinkSync(preparedVideo);
			renameSync(filteredVideo, preparedVideo);
			completeWorkPass(prepareFilter.label ? "Video filters complete" : "Lossless copy complete");

			Logger.info(`[prepare] Filter pass complete`);
		}

		if (prepareFilter?.deferredAutoDenoise) {
			checkCancelled();
			const { plan, backend, gpuDevice, nlmeansParams } = prepareFilter.deferredAutoDenoise;
			const denoisedVideo = join(tempDir, "source_video_denoised.mkv");

			Logger.info(`[prepare] Running segmented GPU auto-denoise (${plan.length} ranges, ${backend} on device ${gpuDevice})`);
			workProgress(0, "Starting auto denoise GPU");

			await runSegmentedAutoDenoiseGpu(
				preparedVideo,
				denoisedVideo,
				plan,
				probe.duration,
				backend,
				gpuDevice,
				tempDir,
				nlmeansParams,
				(i, n, label) => {
					workProgress(n > 0 ? i / n : 0, `Auto denoise GPU, segment ${i}/${n} (${label})`);
				},
				signal,
			);

			unlinkSync(preparedVideo);
			renameSync(denoisedVideo, preparedVideo);
			completeWorkPass("Auto denoise GPU complete");

			Logger.info(`[prepare] Segmented GPU auto-denoise complete`);
		}

		if (prepareFilter?.deferredAvd) {
			checkCancelled();
			const { engine, params, device, level, plan, label } = prepareFilter.deferredAvd;
			const denoisedVideo = join(tempDir, "source_video_denoised.mkv");

			if (plan) {
				Logger.info(`[prepare] Running segmented av-denoise auto-denoise (${plan.length} ranges, ${engine} on device ${device})`);
				workProgress(0, `${label}: starting segments`);

				await runSegmentedAutoDenoiseAvd(
					preparedVideo,
					denoisedVideo,
					plan,
					probe.duration,
					engine,
					params,
					device,
					tempDir,
					(i, n, segLabel) => {
						workProgress(n > 0 ? i / n : 0, `${label}, segment ${Math.min(n, Math.floor(i) + 1)}/${n} (${segLabel})`);
					},
					signal,
				);
			} else if (level) {
				const totalFrames = Math.round(probe.duration * probe.videoStreamFps);
				Logger.info(`[prepare] Running av-denoise (${engine}, level=${level}, device ${device})`);
				workProgress(0, `${label}: analyzing scenes`);

				await runAvdPass({
					inputPath: preparedVideo,
					outputPath: denoisedVideo,
					engine,
					level,
					params,
					device,
					signal,
					onProgress: (current, fps) => {
						workProgress(totalFrames > 0 ? current / totalFrames : 0, `${label}: ${fmtFrames(current, totalFrames)}${fps ? ` (${fps} fps)` : ""}`);
					},
				});
			}

			if (existsSync(denoisedVideo)) {
				unlinkSync(preparedVideo);
				renameSync(denoisedVideo, preparedVideo);
				completeWorkPass(`${label} complete`);
				Logger.info(`[prepare] av-denoise complete`);
			}
		}

		if (sink) await sink.capture(preparedVideo, "prepare.png", "none");

		setStep(S_PREPARE, { status: "done", progress: 100 });

		if (filmGrainStep && restoreFilmGrain) {
			if (!grainReference) {
				setStep(filmGrainStep, { status: "done", progress: 100, detail: "Skipped because nothing was denoised" });
			} else {
				checkCancelled();
				setStep(filmGrainStep, { status: "active", progress: 0, detail: "Measuring film grain" });
				const measuredTable = join(tempDir, "film-grain-measured.tbl");
				let segments: number;
				try {
					segments = await measureFilmGrain({
						sourcePath: grainReference.path,
						denoisedPath: preparedVideo,
						tablePath: measuredTable,
						sampling: job.settings.filmGrainSampling,
						range: job.settings.filmGrainRange ?? "full",
						justEnough: job.settings.filmGrainJustEnough === true,
						crop: grainReference.crop,
						allowVfr: true,
						signal,
						onProgress: (progress) => setStep(filmGrainStep, { progress: progress.percent ?? 0, detail: formatFilmGrainProgress(progress) }),
					});
				} catch (error) {
					if (error instanceof CancelledError) throw error;
					throw new Error(`Film grain measurement failed: ${error instanceof Error ? error.message : String(error)}`);
				} finally {
					rmSync(grainReference.path, { force: true });
				}
				checkCancelled();
				// Measured on this very video, so a preview clip's table already starts at the clip.
				const applied = segments > 0 && writeEncoderFilmGrainTable(measuredTable, join(tempDir, "film-grain.tbl")) > 0;
				if (applied) filmGrainTablePath = measuredTable;
				setStep(filmGrainStep, {
					status: "done",
					progress: 100,
					detail: applied ? `${segments} ${segments === 1 ? "segment" : "segments"}` : "The denoiser removed no measurable grain",
				});
			}
		}

		// HDR10+ metadata is measured on the video as it will be encoded, after crop, downscale and denoise.
		// retone uses every core, so it runs here and not beside another job. A Dolby Vision source gives
		// the scenes its shots. A preview clip has none of the source's frame numbers, so its scenes are measured.
		let hdr10Plus: { path: string; measurement: Hdr10PlusMeasurement } | null = null;
		if (hdr10PlusStep) {
			checkCancelled();
			setStep(hdr10PlusStep, { status: "active", progress: 0, detail: "Measuring HDR10+ metadata" });
			const metadataPath = join(tempDir, "hdr10plus.json");
			try {
				const measurement = await measureHdr10Plus({
					videoPath: preparedVideo,
					dolbyVisionPath: probe.hasDolbyVision && !previewMode ? sourcePath : undefined,
					metadataPath,
					signal,
					onProgress: (progress) => setStep(hdr10PlusStep!, { progress: progress.percent ?? 0, detail: formatFilmGrainProgress(progress) }),
				});
				hdr10Plus = { path: metadataPath, measurement };
				setStep(hdr10PlusStep, { status: "done", progress: 100, detail: describeMeasurement(measurement) });
			} catch (error) {
				if (error instanceof CancelledError) throw error;
				// The encode is still good without HDR10+, so the job goes on as HDR10.
				const reason = error instanceof Error ? error.message : String(error);
				Logger.warn(`[hdr10+] Measuring failed, encoding without HDR10+: ${reason}`);
				setStep(hdr10PlusStep, { status: "done", progress: 100, detail: `Skipped: ${reason}` });
			}
		}

		const skipVideoEncode = job.settings.videoEncode === "off";
		const skipAudioEncode = job.settings.audioEncode === "copy";
		const skipSubtitleProcessing = job.settings.subtitleProcessing === "copy";
		const audioDetect = {
			commentary: job.settings.detectCommentaryAudio,
			descriptive: job.settings.detectDescriptiveAudio,
			karaoke: job.settings.detectKaraokeAudio,
		};

		const translateIsLocal = /(?:localhost|127\.0\.0\.1|\[?::1\]?)(?::|\/|$)/i.test(job.settings.translateBaseUrl ?? "");
		const overlapPolicy = job.settings.translateDuringEncode ?? "auto";
		const overlapTranslate = overlapPolicy === "always" || (overlapPolicy === "auto" && !translateIsLocal);

		const stageAbort = new AbortController();
		const stageSignal = stageAbort.signal;
		const onOuterAbort = () => stageAbort.abort((signal as any)?.reason ?? new CancelledError());
		if (signal) {
			if (signal.aborted) stageAbort.abort((signal as any).reason);
			else signal.addEventListener("abort", onOuterAbort, { once: true });
		}

		let videoMkv: string;
		let audioStreams: AudioStreamInfo[] = [];
		const encodedAudioFiles: string[] = [];
		let subtitleStreams: SubtitleStreamInfo[] = [];
		/** Picture tracks dropped from the output, which OCR can still turn into text tracks. */
		let droppedPictureStreams: SubtitleStreamInfo[] = [];
		let translatedTracks: TranslatedTrack[] = [];

		interface PlannedSubtitle {
			stream: SubtitleStreamInfo;
			subFile: string;
			effectiveLang: string;
			trackName: string;
			trackType: string;
			flagArgs: string[];
		}

		// Subtitle preparation is completed during the parallel encode phase.
		// Mux only consumes these final files and their precomputed decisions.
		const plannedSubs: PlannedSubtitle[] = [];
		const zlibDecisions = new Map<string, boolean>();

		// Font state is populated by subtitle preparation and consumed by mux.
		const sourceExt = extname(sourcePath).toLowerCase();
		const occupiedFontNames = new Set<string>();
		// Fonts still referenced by untouched source subtitle content after the
		// provisional restyle. Only this set may keep source font attachments.
		const sourceAttachmentUsedFonts = new Set<string>();
		let effectiveRemoveUnusedFonts = job.settings.removeUnusedFonts;
		const resolvedFaces = new Map<string, ResolvedFace>();
		/** ASS text of tracks muxed without restyling, which may still draw in an injected family. */
		const unstyledAssText = new Map<string, string>();
		const applyAxes = createFaceMaterializer({ tempDir, occupiedNames: occupiedFontNames, signal: stageSignal });

		const encodeVideo = async (): Promise<void> => {
			if (skipVideoEncode) {
				for (const si of [S_FAST, S_METRICS, S_SCENES, S_ZONES, S_FINAL]) {
					setStep(si, { status: "done", progress: 100, detail: "Skipped because video encoding is off" });
				}
			}

			if (!skipVideoEncode) {
				// ABE or direct encode
				checkCancelled();
				updateJob({ status: "encoding_video" });

				const ivfFile = join(tempDir, "source_video.ivf");
				const inProgressIvf = join(tempDir, "abe_temp", "source_video.ivf");
				const enc = getEncoder(job.settings.encoder);

				const estimatedAudioStreams = (probe.audioStreams || []).filter((s) => !s.title || !/compatibility/i.test(s.title));
				const estimatedAudioBytes = Math.round(
					((estimatedAudioStreams.reduce((sum, s) => {
						const layout = normalizeLayout(s.channelLayout, s.channels);
						return sum + getOpusBitrateForLayout(layout, job.settings.audioBitrates);
					}, 0) *
						1000) /
						8) *
						probe.duration,
				);

				const maxKbps = Math.max(0, Math.round((job.settings.maxBitrateMbps ?? 0) * 1000));

				if (enc.rabbitBoost && job.settings.booster === "rabbit-boost") {
					const totalFrames = Math.max(1, Math.round(probe.duration * probe.videoStreamFps));
					const boostSteps: Record<BoostStage, number> = { fast: S_FAST, scenes: S_SCENES, metrics: S_METRICS, zones: S_ZONES, final: S_FINAL };
					mkdirSync(join(tempDir, "abe_temp"), { recursive: true });
					const telemetry = previewMode ? null : new TelemetryRecorder(job.id, { fps: probe.videoStreamFps, maxKbps, rabbitBoost: true });
					const result = await runRabbitBoost({
						binary: enc.binary,
						input: preparedVideo,
						output: inProgressIvf,
						workDir: join(tempDir, "rabbit_boost"),
						quality: job.settings.quality,
						manual: !enc.speedNames || job.settings.manualQuality ? { crf: job.settings.manualCrf, preset: job.settings.manualPreset } : undefined,
						speedNames: enc.speedNames,
						bitrateModel: enc.bitrateModel,
						finalSpeed: job.settings.finalSpeed,
						colorParams: svtColorParamsFromProbe(probe).split(/\s+/).filter(Boolean),
						customParams: (job.settings.customEncoderParams ?? "").trim().split(/\s+/).filter(Boolean),
						dark: job.settings.boostDarkAware ?? true,
						maxKbps,
						skipBoosting: job.settings.skipBoosting,
						expectedFrames: totalFrames,
						signal: stageSignal,
						onPass: (pass, output, total) => telemetry?.followPass(pass, output, total),
						onFastShare: (share) => telemetry?.setFastShare(share),
						onZones: (zones, base) => telemetry?.setZones(zones, base),
						onStage: (stage, status, detail) => {
							const si = boostSteps[stage];
							if ((stage === "fast" || stage === "final") && status === "done") telemetry?.endPass(stage);
							if (status === "active") setStep(si, { status: "active", progress: 0, detail });
							else setStep(si, { status: "done", progress: 100, detail: detail ?? steps[si]!.detail });
						},
						onProgress: (stage, done, total) => {
							const si = boostSteps[stage];
							let estVideo: string | undefined;
							let estTotal: string | undefined;
							if (stage === "final" && done / total >= 0.02) {
								try {
									const estVideoBytes = statSync(inProgressIvf).size / (done / total);
									estVideo = humanSize(estVideoBytes);
									estTotal = humanSize(estVideoBytes + estimatedAudioBytes + 2 * 1024 * 1024);
									updateJob({ estimatedVideoSize: estVideo, estimatedFinalSize: estTotal });
								} catch {}
							}
							setStep(si, { progress: pct2(done, total), detail: fmtFramesWithFps(done, total, steps[si]!.startedAt, estVideo, estTotal) });
						},
					}).finally(() => telemetry?.finish());
					checkCancelled();
					Logger.info(`[boost] Rabbit Boost: ${result.summary}`);
					if (job.settings.skipBoosting) {
						for (const si of [S_FAST, S_METRICS, S_SCENES, S_ZONES]) setStep(si, { status: "done", progress: 100, detail: "Skipped" });
					}
					if (existsSync(inProgressIvf)) renameSync(inProgressIvf, ivfFile);
				} else if (enc.usesAutoBoost) {
					const colorParams = svtColorParamsFromProbe(probe);
					const custom = job.settings.customEncoderParams?.trim() ?? "";
					// ABE takes the base CRF from --crf in the fast params and the preset from --preset in the final params
					const manual = job.settings.manualQuality;
					const fastParams = manual ? `${colorParams} --crf ${job.settings.manualCrf}` : colorParams;
					const finalParams = `${fastParams}${manual ? ` --preset ${job.settings.manualPreset}` : ""}${custom ? ` ${custom}` : ""}${maxKbps > 0 ? ` --mbr ${maxKbps}` : ""}`;

					const abeArgs = [
						"python3",
						"-u",
						"/opt/Auto-Boost-Essential/Auto-Boost-Essential.py",
						"-i",
						preparedVideo,
						"-t",
						join(tempDir, "abe_temp"),
						"--quality",
						job.settings.quality,
						"--final-speed",
						job.settings.finalSpeed,
						"--fast-params",
						fastParams,
						"--final-params",
						finalParams,
						"--json-stream",
					];

					if (job.settings.skipBoosting) {
						abeArgs.push("-nb");
					}

					const abeProc = Bun.spawn(abeArgs, {
						stdout: "pipe",
						stderr: "pipe",
						cwd: tempDir,
					});

					const onAbortAbe = () => {
						try {
							abeProc.kill("SIGTERM");
						} catch {}
						setTimeout(() => {
							try {
								abeProc.kill("SIGKILL");
							} catch {}
						}, 3000);
					};
					stageSignal?.addEventListener("abort", onAbortAbe, { once: true });

					const abeStageToStep: Record<number, number> = {
						0: S_FAST,
						1: S_METRICS,
						2: S_SCENES,
						3: S_ZONES,
						4: S_FINAL,
					};

					let abeStderr = "";
					let abeLastError = "";

					const handleAbeEvent = (evt: any) => {
						const si = abeStageToStep[evt.stage];

						if (evt.event === "stage" && si !== undefined) {
							setStep(si, {
								status: "active",
								progress: 0,
								detail: evt.total_frames ? fmtFrames(0, evt.total_frames) : undefined,
							});
							return;
						}

						if (evt.event === "progress" && si !== undefined) {
							let estVideo: string | undefined;
							let estTotal: string | undefined;

							if (evt.stage === 4 && evt.current > 0 && evt.total > 0) {
								const frac = evt.current / evt.total;
								if (frac >= 0.02) {
									try {
										const curBytes = statSync(inProgressIvf).size;
										const estVideoBytes = curBytes / frac;
										const estTotalBytes = estVideoBytes + estimatedAudioBytes + 2 * 1024 * 1024;
										estVideo = humanSize(estVideoBytes);
										estTotal = humanSize(estTotalBytes);
										updateJob({
											estimatedVideoSize: estVideo,
											estimatedFinalSize: estTotal,
										});
									} catch {}
								}
							}

							setStep(si, {
								progress: pct2(evt.current, evt.total),
								detail: evt.total ? fmtFramesWithFps(evt.current, evt.total, steps[si]!.startedAt, estVideo, estTotal) : undefined,
							});
							return;
						}

						if (evt.event === "stage_complete" && si !== undefined) {
							setStep(si, {
								status: "done",
								progress: 100,
								detail: evt.total_frames ? fmtFramesWithFps(evt.total_frames, evt.total_frames, steps[si]!.startedAt) : steps[si]!.detail,
							});
							return;
						}

						if (evt.event === "error") {
							abeLastError = evt.message || "Unknown error";
							Logger.error("[ABE error]", { message: evt.message });
						}
					};

					const abeStdoutTask = (async () => {
						if (!abeProc.stdout) return;

						try {
							const reader = abeProc.stdout.getReader();
							const decoder = new TextDecoder();
							let buffer = "";

							while (true) {
								try {
									const { done, value } = await reader.read();
									if (done) break;

									buffer += decoder.decode(value, { stream: true });
									const lines = buffer.split("\n");
									buffer = lines.pop() || "";

									for (const rawLine of lines) {
										const line = rawLine.trim();
										if (!line) continue;

										try {
											const evt = JSON.parse(line);
											handleAbeEvent(evt);
										} catch {
											Logger.warn(`[ABE stdout non-json]`, { output: rawLine });
										}
									}
								} catch {
									break;
								}
							}

							buffer += decoder.decode();

							const trailing = buffer.trim();
							if (trailing) {
								try {
									const evt = JSON.parse(trailing);
									handleAbeEvent(evt);
								} catch {
									Logger.warn(`[ABE stdout trailing non-json]`, { output: trailing });
								}
							}
						} catch {}
					})();

					const abeStderrTask = (async () => {
						if (!abeProc.stderr) return;

						try {
							const reader = abeProc.stderr.getReader();
							const decoder = new TextDecoder();

							while (true) {
								try {
									const { done, value } = await reader.read();
									if (done) break;

									const chunk = decoder.decode(value, { stream: true });
									abeStderr += chunk;

									if (chunk.trim()) {
										Logger.error("[ABE stderr]", { error: chunk.trimEnd() });
									}
								} catch {
									break;
								}
							}

							abeStderr += decoder.decode();
						} catch {}
					})();

					const [abeCode] = await Promise.all([abeProc.exited, abeStdoutTask, abeStderrTask]);
					stageSignal?.removeEventListener("abort", onAbortAbe);
					checkCancelled();

					if (abeCode !== 0) {
						const exitSignal = abeCode > 128 ? describeExitCode(abeCode) : null;
						const detail = abeLastError || abeStderr.trim().slice(-500) || exitSignal || "No error details available";
						throw new Error(`Auto-Boost-Essential failed (exit ${abeCode}): ${detail}`);
					}

					if (job.settings.skipBoosting) {
						// Skip boosting: mark ABE-only steps as done (skipped)
						for (const si of [S_FAST, S_METRICS, S_SCENES, S_ZONES]) {
							setStep(si, { status: "done", progress: 100, detail: "Skipped" });
						}
					}
				} else {
					// DIRECT ENCODE
					// ABE-only steps don't apply (mark them skipped)
					for (const si of [S_FAST, S_METRICS, S_SCENES, S_ZONES]) {
						setStep(si, { status: "done", progress: 100, detail: `Skipped: ${enc.label}` });
					}

					setStep(S_FINAL, { status: "active", progress: 0 });

					const colorParams = svtColorParamsFromProbe(probe); // string of SVT --flags
					const totalFrames = Math.max(1, Math.round(probe.duration * probe.videoStreamFps));

					const customParams = (job.settings.customEncoderParams || "").trim();
					const customList = customParams.length > 0 ? customParams.split(/\s+/) : [];

					// Tritium sends any input without a .y4m/.yuv extension to FFMS2
					const y4mFifo = join(tempDir, "direct_fifo.y4m");
					try {
						unlinkSync(y4mFifo);
					} catch {}
					const mkfifoRes = await run(["mkfifo", y4mFifo], { signal: stageSignal });
					if (mkfifoRes.code !== 0) {
						throw new Error(`Failed to create encode FIFO: ${mkfifoRes.stderr || mkfifoRes.stdout}`);
					}

					const ffArgs = [
						"ffmpeg",
						"-nostdin",
						"-y",
						"-i",
						preparedVideo,
						"-fps_mode",
						"passthrough",
						"-f",
						"yuv4mpegpipe",
						"-strict",
						"-1",
						"-pix_fmt",
						"yuv420p10le",
						y4mFifo,
					];
					const encArgs = [
						enc.binary,
						"-i",
						y4mFifo,
						"--progress",
						"2",
						...colorParams.split(/\s+/).filter(Boolean),
						"--crf",
						String(job.settings.manualCrf),
						"--preset",
						String(job.settings.manualPreset),
						...customList,
						"-b",
						inProgressIvf,
					];

					mkdirSync(join(tempDir, "abe_temp"), { recursive: true });

					const ffProc = Bun.spawn(ffArgs, { stdout: "ignore", stderr: "ignore", cwd: tempDir });
					const encProc = Bun.spawn(encArgs, {
						stdout: "ignore",
						stderr: "pipe",
						cwd: tempDir,
					});

					const onAbort = () => {
						for (const p of [ffProc, encProc]) {
							try {
								p.kill("SIGTERM");
							} catch {}
						}
						setTimeout(() => {
							for (const p of [ffProc, encProc]) {
								try {
									p.kill("SIGKILL");
								} catch {}
							}
						}, 3000);
					};
					stageSignal?.addEventListener("abort", onAbort, { once: true });

					// Parse SVT stderr/stdout progress for the current frame count.
					let encStderr = "";

					const stderrTask = (async () => {
						if (!encProc.stderr) return;

						const reader = encProc.stderr.getReader();
						const decoder = new TextDecoder();
						let buffer = "";

						const handleProgressLine = (rawLine: string) => {
							const line = stripAnsiAndControls(rawLine).trim();

							// Supports:
							//   Encoding frame   123
							//   Encoding:   123 Frames @ 8.67 fps | ...
							const m = line.match(/Encoding frame\s+(\d+)/i) || line.match(/Encoding:\s*(\d+)\s+Frames?\b/i);

							if (!m) return;

							const current = parseInt(m[1]!, 10);
							if (!Number.isFinite(current) || current <= 0) return;

							let estVideo: string | undefined;
							let estTotal: string | undefined;

							const frac = current / totalFrames;

							if (frac >= 0.02) {
								try {
									const curBytes = statSync(inProgressIvf).size;
									const estVideoBytes = curBytes / frac;
									const estTotalBytes = estVideoBytes + estimatedAudioBytes + 2 * 1024 * 1024;

									estVideo = humanSize(estVideoBytes);
									estTotal = humanSize(estTotalBytes);

									updateJob({
										estimatedVideoSize: estVideo,
										estimatedFinalSize: estTotal,
									});
								} catch {}
							}

							setStep(S_FINAL, {
								progress: pct2(current, totalFrames),
								detail: fmtFramesWithFps(current, totalFrames, steps[S_FINAL]!.startedAt, estVideo, estTotal),
							});
						};

						while (true) {
							let chunk;

							try {
								chunk = await reader.read();
							} catch {
								break;
							}

							if (chunk.done) break;

							const text = decoder.decode(chunk.value, { stream: true });
							encStderr += text;
							buffer += text;

							const lines = buffer.split(/\r|\n/);
							buffer = lines.pop() || "";

							for (const line of lines) {
								handleProgressLine(line);
							}
						}

						if (buffer.trim()) {
							handleProgressLine(buffer);
						}
					})();

					const encCode = await encProc.exited;

					try {
						ffProc.kill("SIGTERM");
					} catch {}
					await ffProc.exited;
					await stderrTask;

					stageSignal?.removeEventListener("abort", onAbort);

					try {
						unlinkSync(y4mFifo);
					} catch {}

					checkCancelled();

					if (encCode !== 0) {
						const detail = encStderr.trim().slice(-500) || describeExitCode(encCode);
						throw new Error(`${enc.label} failed (exit ${encCode}): ${detail}`);
					}

					setStep(S_FINAL, { status: "done", progress: 100 });

					if (existsSync(inProgressIvf)) renameSync(inProgressIvf, ivfFile);
				}

				if (!existsSync(ivfFile)) {
					throw new Error("Encoder did not produce output .ivf file");
				}

				// The encoder's input against its output. Measured before HDR10+ goes in, so that step knows a table follows.
				if (filmGrainStep && restoreFromEncode) {
					checkCancelled();
					setStep(filmGrainStep, { status: "active", progress: 0, detail: "Measuring the grain the encode smoothed away" });
					const measuredTable = join(tempDir, "film-grain-measured.tbl");
					let segments: number;
					try {
						segments = await measureFilmGrain({
							sourcePath: preparedVideo,
							denoisedPath: ivfFile,
							tablePath: measuredTable,
							sampling: job.settings.filmGrainSampling,
							range: job.settings.filmGrainRange ?? "full",
							justEnough: job.settings.filmGrainJustEnough === true,
							allowVfr: true,
							signal: stageSignal,
							onProgress: (progress) => setStep(filmGrainStep, { progress: progress.percent ?? 0, detail: formatFilmGrainProgress(progress) }),
						});
					} catch (error) {
						if (error instanceof CancelledError || stageSignal.aborted) throw error;
						throw new Error(`Film grain measurement failed: ${error instanceof Error ? error.message : String(error)}`);
					}
					checkCancelled();
					const applied = segments > 0 && writeEncoderFilmGrainTable(measuredTable, join(tempDir, "film-grain.tbl")) > 0;
					if (applied) filmGrainTablePath = measuredTable;
					setStep(filmGrainStep, {
						status: "done",
						progress: 100,
						detail: applied ? `${segments} ${segments === 1 ? "segment" : "segments"}` : "The encode lost no measurable grain",
					});
				}

				// HDR10+ goes in before the grain, so regrain's verify decodes the stream with both.
				// Without a grain table retone decodes it itself.
				if (hdr10Plus) {
					checkCancelled();
					const encodeDetail = steps[S_FINAL]!.detail;
					setStep(S_FINAL, { detail: "Writing HDR10+ metadata" });
					const hdrIvf = join(tempDir, "source_video_hdr10plus.ivf");
					rmSync(hdrIvf, { force: true });
					const hdrRes = await runRetone(hdr10PlusApplyArgs(ivfFile, hdr10Plus.path, hdrIvf, !filmGrainTablePath), stageSignal, (progress) =>
						setStep(S_FINAL, { detail: `Writing HDR10+ metadata | ${formatFilmGrainProgress(progress)}` }),
					);
					checkCancelled();
					if (hdrRes.code === 0 && existsSync(hdrIvf) && statSync(hdrIvf).size > 0) {
						renameSync(hdrIvf, ivfFile);
					} else {
						// An encode that took hours is kept, as HDR10 without the dynamic metadata.
						rmSync(hdrIvf, { force: true });
						const reason = retoneErrorText(hdrRes);
						Logger.warn(`[hdr10+] Writing HDR10+ metadata failed, keeping the encode without it: ${reason}`);
						if (hdr10PlusStep) setStep(hdr10PlusStep, { detail: `Not written: ${reason}` });
						hdr10Plus = null;
					}
					setStep(S_FINAL, { detail: encodeDetail });
				}

				// SVT-AV1 reads only the first entry of a table, so the grain is written into the
				// finished stream instead. That keeps every scene's own grain.
				if (filmGrainTablePath) {
					checkCancelled();
					const encodeDetail = steps[S_FINAL]!.detail;
					setStep(S_FINAL, { detail: "Applying film grain" });
					const grainIvf = join(tempDir, "source_video_grain.ivf");
					rmSync(grainIvf, { force: true });
					const applyArgs = ["regrain", "apply", ivfFile, "-o", grainIvf, "-t", join(tempDir, "film-grain.tbl"), "-y", "--verify", "--progress", "json"];
					if (job.settings.filmGrainStatic) applyArgs.push("--static-grain");
					const grainRes = await runRegrain(applyArgs, stageSignal, (progress) =>
						setStep(S_FINAL, { detail: `Applying film grain | ${formatFilmGrainProgress(progress)}` }),
					);
					checkCancelled();
					if (grainRes.code !== 0 || !existsSync(grainIvf) || statSync(grainIvf).size === 0)
						throw new Error(`Adding film grain failed: ${regrainErrorText(grainRes.error, grainRes.stderr, grainRes.code)}`);
					renameSync(grainIvf, ivfFile);
					setStep(S_FINAL, { detail: encodeDetail });
				}

				videoMkv = join(tempDir, "video_only.mkv");
				const muxVidRes = await run(["mkvmerge", "-o", videoMkv, ivfFile], { signal: stageSignal });
				if (muxVidRes.code !== 0 && muxVidRes.code !== 1) {
					throw new Error(`mkvmerge video: ${muxVidRes.stderr || muxVidRes.stdout}`);
				}
				updateJob({ encodedVideoSize: humanSize(statSync(videoMkv).size) });
			} else {
				// FFV1 prepared video is the final video track.
				videoMkv = preparedVideo;
				setStep(S_FINAL, { status: "done", progress: 100, detail: "Skipped because video encoding is off" });
			}
		};

		const doAudio = async (): Promise<void> => {
			checkCancelled();
			setStep(S_AUDIO, { status: "active", progress: 0 });
			updateJob({ status: "encoding_audio" });

			// Preview: reuse the whole-source audio selection so every clip keeps identical ordering/naming.
			audioStreams = opts.precomputed ? opts.precomputed.audioStreams : selectAudioStreams(probe.audioStreams || [], job.settings);

			const sortedTypes = audioStreams.map((s) => `${s.language || "und"}:${detectAudioTrackType(s, audioDetect)}:${s.channels || "?"}ch`);
			Logger.info(`[audio] Track order: ${sortedTypes.join(", ")}`);

			if (skipAudioEncode) {
				setStep(S_AUDIO, {
					status: "done",
					progress: 100,
					detail: "Skipped because audio was copied from source",
				});
			} else if (audioStreams.length === 0) {
				setStep(S_AUDIO, { status: "done", progress: 100, detail: "No audio streams" });
			} else {
				setStep(S_AUDIO, { progress: 5, detail: `Extracting ${audioStreams.length} audio stream(s)` });

				interface AudioEncodeJob {
					index: number;
					flacFile: string;
					opusFile: string;
					bitrate: number;
					copy: boolean;
				}

				const audioJobs: AudioEncodeJob[] = [];

				for (let i = 0; i < audioStreams.length; i++) {
					checkCancelled();

					const stream = audioStreams[i]!;
					const flacFile = join(tempDir, `audio_${i}.flac`);
					const opusFile = join(tempDir, `audio_${i}.opus`);
					encodedAudioFiles.push(opusFile);

					const bitrate = opusBitrateFor(stream, job.settings);

					const delayMs = stream.delayMs;
					const delaySec = delayMs / 1000;

					const sourceKbps = stream.bitrate ? stream.bitrate / 1000 : undefined;
					const canCopy = delayMs === 0 && canKeepOpus(stream, bitrate);

					if (canCopy) {
						const copyArgs = [
							"ffmpeg",
							"-y",
							"-i",
							sourcePath,
							"-map",
							`0:${stream.index}`,
							"-vn",
							"-sn",
							"-dn",
							"-map_metadata",
							"-1",
							"-map_chapters",
							"-1",
							"-c:a",
							"copy",
							opusFile,
						];
						const copyRes = await run(copyArgs, { signal: stageSignal });
						if (copyRes.code !== 0) {
							throw new Error(`FFmpeg audio copy failed for stream ${i}: ${copyRes.stderr || copyRes.stdout}`);
						}

						audioJobs.push({ index: i, flacFile, opusFile, bitrate, copy: true });
						Logger.info(`[audio] Stream ${i} already Opus @ ~${Math.round(sourceKbps ?? 0)}kbps (<= ${bitrate}kbps target). Copying without re-encode.`);

						setStep(S_AUDIO, {
							progress: 5 + Math.round(((i + 1) / audioStreams.length) * 35),
							detail: `Copying audio (${i + 1}/${audioStreams.length})`,
						});
						continue;
					}

					const ffArgs = ["ffmpeg", "-y", "-i", sourcePath, "-map", `0:${stream.index}`, "-vn", "-sn", "-dn", "-c:a", "flac"];

					if (delaySec < 0) {
						ffArgs.push("-af", `atrim=start=${Math.abs(delaySec)}`);
					} else if (delaySec > 0) {
						ffArgs.push("-af", `adelay=${delayMs}:all=1`);
					}

					ffArgs.push(flacFile);

					const ffRes = await run(ffArgs, { signal: stageSignal });
					if (ffRes.code !== 0) {
						throw new Error(`FFmpeg audio extraction failed for stream ${i}: ${ffRes.stderr || ffRes.stdout}`);
					}

					audioJobs.push({ index: i, flacFile, opusFile, bitrate, copy: false });

					setStep(S_AUDIO, {
						progress: 5 + Math.round(((i + 1) / audioStreams.length) * 35),
						detail: `Extracting audio (${i + 1}/${audioStreams.length})`,
					});
				}

				setStep(S_AUDIO, { progress: 40, detail: `Encoding ${audioJobs.length} audio stream(s)` });

				const concurrency = Math.max(1, Math.min(audioJobs.length, cpus().length));
				let nextJob = 0;
				let completed = 0;
				let failed = false;

				const encodeWorker = async (): Promise<void> => {
					while (!failed) {
						const jobIdx = nextJob++;
						if (jobIdx >= audioJobs.length) return;

						try {
							checkCancelled();

							const aj = audioJobs[jobIdx]!;

							if (aj.copy) {
								completed++;
								setStep(S_AUDIO, {
									progress: 40 + Math.round((completed / audioJobs.length) * 60),
									detail: `Encoding audio (${completed}/${audioJobs.length})`,
								});
								continue;
							}

							const opusRes = await run(opusencArgs(aj.flacFile, aj.opusFile, aj.bitrate, job.settings), { signal: stageSignal });
							if (opusRes.code !== 0) {
								throw new Error(`Audio encoding failed for stream ${aj.index}: ${opusRes.stderr || opusRes.stdout}`);
							}

							completed++;
							setStep(S_AUDIO, {
								progress: 40 + Math.round((completed / audioJobs.length) * 60),
								detail: `Encoding audio (${completed}/${audioJobs.length})`,
							});
						} catch (err) {
							failed = true;
							throw err;
						}
					}
				};

				await Promise.all(Array.from({ length: concurrency }, () => encodeWorker()));

				setStep(S_AUDIO, { status: "done", progress: 100 });
			}
		};

		const doSubtitleAnalysis = async (): Promise<void> => {
			if (skipSubtitleProcessing) return;

			checkCancelled();
			setStep(S_SUBS, { status: "active", progress: 0, detail: "Analyzing subtitle tracks" });

			try {
				if (opts.precomputed) {
					// Preview: reuse the whole-source subtitle selection.
					subtitleStreams = opts.precomputed.subtitleStreams;
				} else {
					const allSubtitleStreams = filterIgnoredTracks(probe.subtitleStreams || [], DEFAULT_IGNORE_KEYWORD, "subtitle");
					await analyzeSubtitleStreams(
						allSubtitleStreams,
						sourcePath,
						tempDir,
						{
							langDetect: job.settings.subtitleLangDetect,
							langDetectConfidence: job.settings.subtitleLangDetectConfidence,
							detectSignsSongs: job.settings.detectSignsSongs,
							detectSDH: job.settings.detectSDH,
							detectHonorifics: job.settings.detectHonorifics,
							signsSongsStyleRatio: job.settings.signsSongsStyleRatio,
							signsSongsLineRatio: job.settings.signsSongsLineRatio,
							sdhRatioThreshold: job.settings.sdhRatioThreshold,
							sdhMinLines: job.settings.sdhMinLines,
							honorificsMinCount: job.settings.honorificsMinCount,
							honorificsRatio: job.settings.honorificsRatio,
							assumeMislabeled: job.settings.assumeMislabeledTracks,
						},
						stageSignal,
					);

					const sortedSubtitleStreams = sortSubtitleStreams(allSubtitleStreams, {
						sourcePriority: job.settings.subtitleSourcePriority,
						fansubTiebreak: job.settings.subtitleFansubTiebreak,
						formatPriority: job.settings.subtitleFormatPriority,
						languagePriority: job.settings.subtitleLanguagePriority,
					});

					const allowedSubLangs = job.settings.subtitleLanguages || [];
					const langFilteredSubs = filterStreamsByLanguage(sortedSubtitleStreams, allowedSubLangs, "subtitle");
					const skippedSubLang = sortedSubtitleStreams.length - langFilteredSubs.length;
					if (skippedSubLang > 0) {
						Logger.info(`[subtitle] Filtered ${skippedSubLang} track(s) not in [${allowedSubLangs.join(", ")}]`);
					}

					const typeFilters = {
						removeSDH: job.settings.removeSDHSubtitles,
						removeCommentary: job.settings.removeCommentarySubtitles,
						removeForcedSignsSongs: job.settings.removeForcedSignsSongs,
						removeStoryboard: job.settings.removeStoryboardSubtitles,
						removeHonorifics: job.settings.removeHonorificsSubtitles,
					};
					const typeFilteredSubs = filterSubtitleTypes(langFilteredSubs, { ...typeFilters, dropPicture: job.settings.dropPictureSubtitles });
					if (job.settings.dropPictureSubtitles && ocrEnabled(job.settings))
						droppedPictureStreams = filterSubtitleTypes(langFilteredSubs, { ...typeFilters, dropPicture: false }).filter((s) => !isTextSubtitleCodec(s.codec));
					const droppedByTypeSubs = langFilteredSubs.length - typeFilteredSubs.length;
					if (droppedByTypeSubs > 0) {
						Logger.info(`[subtitle] Dropped ${droppedByTypeSubs} track(s) by type/format filters`);
					}

					subtitleStreams = job.settings.dedupeSubtitles
						? deduplicateSubtitleStreams(typeFilteredSubs, { acrossFormat: job.settings.dedupeAcrossFormat })
						: typeFilteredSubs;

					if (job.settings.dedupeSubtitles && typeFilteredSubs.length !== subtitleStreams.length) {
						Logger.info(`[subtitle] Deduplicated ${typeFilteredSubs.length - subtitleStreams.length} redundant track(s)`);
					}
				}

				setStep(S_SUBS, {
					progress: 10,
					detail: subtitleStreams.length ? `Selected ${subtitleStreams.length} subtitle track(s)` : "No subtitle streams",
				});
			} catch (err) {
				setStep(S_SUBS, { status: "error", progress: 100 });
				throw err;
			}
		};

		const doTranslate = async (): Promise<void> => {
			checkCancelled();
			setStep(S_TRANSLATE, { status: "active", progress: 0 });
			// Without subtitle tracks there is nothing to translate from, but subtitles can still be downloaded.
			const canAddSubtitles = subtitleStreams.length > 0 || droppedPictureStreams.length > 0 || subtitleDownloadEnabled(job.settings);
			const addsSubtitles = job.settings.translateSubtitles || ocrEnabled(job.settings);
			if (!skipSubtitleProcessing && addsSubtitles && !previewMode && canAddSubtitles) {
				try {
					translatedTracks = await runTranslateStep({
						subtitleStreams,
						inputPath: sourcePath,
						tempDir,
						settings: job.settings,
						subtitleStyle: { ...DEFAULT_STYLE_APPEARANCE, fontName: job.settings.fontGroup },
						organization: config.organization,
						seriesNotesDir: seriesNotesDir(config),
						downloadCacheDir: config.tempDir,
						identityPath: job.inputPath,
						probe,
						droppedPictureStreams,
						signal: stageSignal,
						onStatus: (message) => setStep(S_TRANSLATE, { detail: message }),
						onWarning: (warning) => updateJob({ warning }),
						onProgress: ({ done, total }) => {
							const overall = total > 0 ? Math.round((done / total) * 100) : 0;
							setStep(S_TRANSLATE, { progress: overall, detail: `Translating ${done}/${total} lines` });
						},
					});
					setStep(S_TRANSLATE, {
						status: "done",
						progress: 100,
						detail: describeAddedSubtitles(translatedTracks),
					});
				} catch (err) {
					setStep(S_TRANSLATE, { status: "error", progress: 100 });
					throw err;
				}
			} else {
				setStep(S_TRANSLATE, { status: "done", progress: 100, detail: "Skipped" });
			}
		};

		const updateSubtitlePrepSummary = (): void => {
			if (skipSubtitleProcessing) return;

			const readyFiles = [...plannedSubs.map((planned) => planned.subFile), ...translatedTracks.map((track) => track.file)].filter((file) => existsSync(file));
			const compressedCount = readyFiles.reduce((count, file) => count + (zlibDecisions.get(file) ? 1 : 0), 0);

			setStep(S_SUBS, {
				status: "done",
				progress: 100,
				detail: job.settings.compressSubtitles ? `${compressedCount} of ${readyFiles.length} track(s) compressed` : `${readyFiles.length} track(s) ready`,
			});
		};

		const doSubtitlePrep = async (): Promise<void> => {
			checkCancelled();
			setStep(S_SUBS, { status: "active", progress: Math.max(steps[S_SUBS]!.progress, 10), detail: "Planning subtitle tracks" });

			if (skipSubtitleProcessing) {
				setStep(S_SUBS, { status: "done", progress: 100, detail: "Skipped because subtitles were copied from source" });
				return;
			}
			if (subtitleStreams.length === 0) {
				Logger.info("[subtitle] No subtitle streams found");
				setStep(S_SUBS, { status: "done", progress: 100, detail: "No subtitle streams" });
				return;
			}

			try {
				const subSortedTypes = subtitleStreams.map((stream) => `${stream.language || "und"}:${detectSubtitleTrackType(stream)}`);
				Logger.info(`[subtitle] Track order: ${subSortedTypes.join(", ")}`);

				for (const track of planSubtitleTracks(subtitleStreams, { renameTracks: job.settings.renameSubtitleTracks })) {
					plannedSubs.push({
						stream: track.stream,
						subFile: join(tempDir, `sub_${track.stream.index}.mkv`),
						effectiveLang: track.effectiveLang,
						trackName: track.trackName,
						trackType: track.trackType,
						flagArgs: subtitleFlagArgs(track),
					});
				}

				setStep(S_SUBS, { progress: 15, detail: `Planned ${plannedSubs.length} subtitle track(s)` });

				if (plannedSubs.length > 0) {
					checkCancelled();
					setStep(S_SUBS, { progress: 20, detail: `Extracting ${plannedSubs.length} subtitle track(s)` });

					const extractArgs: string[] = ["ffmpeg", "-y", "-i", sourcePath];
					for (const planned of plannedSubs) {
						extractArgs.push("-map", `0:${planned.stream.index}`, "-c:s", "copy", "-vn", "-an", "-map_chapters", "-1", "-map_metadata", "-1", planned.subFile);
					}

					const extractRes = await run(extractArgs, { signal: stageSignal });
					checkCancelled();

					if (extractRes.code !== 0) {
						// One bad track fails the whole batch. Fall back to per-track
						// extraction so every other valid track can still be kept.
						Logger.warn(`[subtitle] Single-pass extraction failed, falling back to per-track: ${extractRes.stderr || extractRes.stdout}`);
						for (let i = 0; i < plannedSubs.length; i++) {
							checkCancelled();
							const planned = plannedSubs[i]!;
							const res = await run(
								[
									"ffmpeg",
									"-y",
									"-i",
									sourcePath,
									"-map",
									`0:${planned.stream.index}`,
									"-c:s",
									"copy",
									"-vn",
									"-an",
									"-map_chapters",
									"-1",
									"-map_metadata",
									"-1",
									planned.subFile,
								],
								{ signal: stageSignal },
							);
							if (res.code !== 0) {
								Logger.warn(`[subtitle] Failed to extract track ${planned.stream.index}, skipping: ${res.stderr || res.stdout}`);
							}
							setStep(S_SUBS, {
								progress: 20 + Math.round(((i + 1) / plannedSubs.length) * 40),
								detail: `Extracting subtitles (${i + 1}/${plannedSubs.length})`,
							});
						}
					}

					setStep(S_SUBS, { progress: 60, detail: `Extracted ${plannedSubs.length} subtitle track(s)` });
				}

				// Subtitle styling - SRT->ASS conversion and/or ASS dialogue-font restyle.
				if (job.settings.convertSrtToAss || job.settings.restyleAssFont || job.settings.removeUnusedFonts) {
					setStep(S_SUBS, { progress: 65, detail: "Preparing subtitle styles and fonts" });

					const targets = new Set(job.settings.assRestyleTargets);
					const probeFamily = "__RabbitEncoderInjectedFontProbe_4F3A8B__";
					const probeFamilyNormalized = normalizeFontName(probeFamily);

					interface PreparedAss {
						rawPath: string;
						rawText: string;
						kind: "converted-srt" | "ass";
						restyle: boolean;
					}

					const preparedAss = new Map<number, PreparedAss>();

					// Pass 1: materialize every subtitle we may need to inspect as ASS.
					// No injected family is chosen yet.
					for (const planned of plannedSubs) {
						if (!existsSync(planned.subFile)) continue;
						const codec = planned.stream.codec.toLowerCase();
						const isSrt = codec === "subrip" || codec === "srt";
						const isAss = codec === "ass" || codec === "ssa";

						if (job.settings.convertSrtToAss && isSrt) {
							const rawPath = join(tempDir, `sub_${planned.stream.index}.conv.ass`);
							const result = await run(["ffmpeg", "-y", "-i", planned.subFile, "-map", "0:s:0", "-c:s", "ass", rawPath], {
								signal: stageSignal,
							});
							if (result.code === 0 && existsSync(rawPath)) {
								preparedAss.set(planned.stream.index, {
									rawPath,
									rawText: readFileSync(rawPath, "utf-8"),
									kind: "converted-srt",
									restyle: true,
								});
							} else {
								Logger.warn(`[subtitle] SRT→ASS conversion failed for track ${planned.stream.index}; keeping original`);
							}
						} else if (isAss) {
							const rawPath = join(tempDir, `sub_${planned.stream.index}.raw.ass`);
							const materialized = await materializeAssForInspection(sourcePath, planned.stream.index, planned.subFile, rawPath, stageSignal);
							if (materialized.ok) {
								preparedAss.set(planned.stream.index, {
									rawPath,
									rawText: readFileSync(rawPath, "utf-8"),
									kind: "ass",
									restyle: job.settings.restyleAssFont && targets.has(planned.trackType),
								});
							} else if (materialized.empty) {
								Logger.debug(`[fonts] ASS track ${planned.stream.index} has no subtitle packets; ` + "it contributes no used fonts");
							} else {
								effectiveRemoveUnusedFonts = false;
								Logger.warn(
									`[fonts] Could not inspect ASS track ${planned.stream.index}; ` +
										`preserving all source font attachments for safety (${materialized.detail})`,
								);
							}
						}
					}

					// Pass 2: determine which *source* font families remain referenced after
					// the intended restyle. A private placeholder stands in for Rabbit's
					// injected face, so a restyled dialogue reference is not mistaken for a
					// reason to retain a same-named source attachment. Untouched signs,
					// songs, inline \fn overrides, and non-targeted styles remain visible.
					sourceAttachmentUsedFonts.clear();
					for (const prepared of preparedAss.values()) {
						let probeText = prepared.rawText;
						if (prepared.kind === "converted-srt") {
							probeText = styleSrtAss(prepared.rawText, { ...DEFAULT_STYLE_APPEARANCE, fontName: probeFamily });
						} else if (prepared.restyle) {
							probeText = restyleAssDialogueFont(prepared.rawText, { ...DEFAULT_STYLE_APPEARANCE, fontName: probeFamily }, true);
						}
						for (const font of extractUsedFonts(probeText)) {
							if (font !== probeFamilyNormalized) sourceAttachmentUsedFonts.add(font);
						}
					}

					// Only source fonts which will survive the unused-font pass reserve a
					// family identity. Therefore an unused Noto Sans does not force
					// "Noto Sans 2", while a Noto Sans still used by signs does.
					if (sourceExt === ".mkv" || sourceExt === ".mks") {
						const sourceNames = await scanMkvAttachmentFontNames(sourcePath, tempDir, sourceAttachmentUsedFonts, effectiveRemoveUnusedFonts, stageSignal);
						if (sourceNames) {
							for (const name of sourceNames) occupiedFontNames.add(name);
						} else {
							effectiveRemoveUnusedFonts = false;
							Logger.warn("[fonts] Source font collision scan failed. Preserving source attachments and using best-effort numbering.");
						}
					}

					// Pass 3: perform the real transform using the final collision-free
					// family selected from the retained source-font inventory.
					for (const planned of plannedSubs) {
						const prepared = preparedAss.get(planned.stream.index);
						if (!prepared) continue;

						if (prepared.kind === "converted-srt") {
							const { face: baseFace, appearance } = fontRegistry.resolveFaceAndStyle(job.settings.fontGroup, planned.effectiveLang, prepared.rawText);
							const face = await applyAxes(baseFace, appearance);
							const family = face?.family ?? job.settings.fontGroup;
							const outAss = join(tempDir, `sub_${planned.stream.index}.styled.ass`);
							writeFileSync(outAss, styleSrtAss(prepared.rawText, { ...appearance, fontName: family }), "utf-8");
							planned.subFile = outAss;
							if (face) resolvedFaces.set(face.path, face);
							if (!face) Logger.warn(`[fonts] No face for group "${job.settings.fontGroup}" (track ${planned.stream.index})`);
						} else if (prepared.restyle) {
							const { face: baseFace, appearance } = fontRegistry.resolveFaceAndStyle(job.settings.fontGroup, planned.effectiveLang, prepared.rawText);
							const face = await applyAxes(baseFace, appearance);
							const family = face?.family ?? job.settings.fontGroup;
							const outAss = join(tempDir, `sub_${planned.stream.index}.styled.ass`);
							writeFileSync(outAss, restyleAssDialogueFont(prepared.rawText, { ...appearance, fontName: family }, true), "utf-8");
							planned.subFile = outAss;
							if (face) resolvedFaces.set(face.path, face);
						} else {
							unstyledAssText.set(planned.subFile, prepared.rawText);
						}
					}
				}

				setStep(S_SUBS, { progress: 85, detail: "Subtitle tracks prepared" });

				if (job.settings.compressSubtitles) {
					const minSavings = job.settings.compressSubtitlesMinSavings ?? 10;
					const readyPlannedSubs = plannedSubs.filter((planned) => existsSync(planned.subFile));

					for (let i = 0; i < readyPlannedSubs.length; i++) {
						checkCancelled();
						const planned = readyPlannedSubs[i]!;
						setStep(S_SUBS, {
							progress: 85 + Math.round((i / Math.max(1, readyPlannedSubs.length)) * 15),
							detail: `Probing subtitle compression (${i + 1}/${readyPlannedSubs.length})`,
						});
						zlibDecisions.set(planned.subFile, await zlibWorthIt(planned.subFile, tempDir, minSavings, stageSignal));
					}
				}

				updateSubtitlePrepSummary();
			} catch (err) {
				setStep(S_SUBS, { status: "error", progress: 100 });
				throw err;
			}
		};

		// Translated and downloaded files do not exist until doTranslate completes,
		// so their final font and compression probes form a tiny trailing step after
		// both parallel jobs. The font pass shares the native tracks' face choices,
		// which subtitle preparation has made by then.
		const finishTranslatedTracks = async (): Promise<void> => {
			if (skipSubtitleProcessing) return;

			// The source fonts the output keeps can draw text the translation gives a font that lacks it.
			let keptFonts: KeptFont[] = [];
			if ((sourceExt === ".mkv" || sourceExt === ".mks") && translatedTracks.some((track) => track.format === "ass")) {
				try {
					const fonts = await readInputFonts(sourcePath, -1, join(tempDir, "kept_fonts"), stageSignal);
					const kept = effectiveRemoveUnusedFonts ? fonts.filter((font) => font.names.some((name) => sourceAttachmentUsedFonts.has(name))) : fonts;
					keptFonts = await readKeptFonts(kept, stageSignal);
				} catch (err: any) {
					Logger.warn(`[fonts] Could not read the source fonts for the added subtitles: ${err?.message ?? err}`);
				}
			}
			const finished = await finishAddedTracks(translatedTracks, job.settings, tempDir, applyAxes, keptFonts, stageSignal);
			for (const face of finished.faces) resolvedFaces.set(face.path, face);
			for (const name of finished.keptNames) sourceAttachmentUsedFonts.add(name);
			checkCancelled();

			if (job.settings.compressSubtitles && translatedTracks.length > 0) {
				const minSavings = job.settings.compressSubtitlesMinSavings ?? 10;
				for (const track of translatedTracks) {
					checkCancelled();
					if (!existsSync(track.file)) continue;
					zlibDecisions.set(track.file, await zlibWorthIt(track.file, tempDir, minSavings, stageSignal));
				}
			}

			updateSubtitlePrepSummary();
		};

		try {
			if (overlapTranslate) {
				// Source subtitle preparation and translation both depend only
				// on analysis, so they can run together alongside video/audio.
				const subsPipeline = doSubtitleAnalysis().then(async () => {
					await Promise.all([doTranslate(), doSubtitlePrep()]);
					await finishTranslatedTracks();
				});
				await Promise.all([encodeVideo(), doAudio(), subsPipeline]);
			} else {
				// Keep a local LLM off the video encode, while still overlapping
				// source-only subtitle preparation with video and audio.
				await Promise.all([encodeVideo(), doAudio(), doSubtitleAnalysis().then(doSubtitlePrep)]);
				await doTranslate();
				await finishTranslatedTracks();
			}
		} catch (err) {
			stageAbort.abort(err);
			throw err;
		} finally {
			signal?.removeEventListener("abort", onOuterAbort);
		}

		checkCancelled();
		setStep(S_MUX, { status: "active", progress: 0, detail: "Merging MKV" });
		updateJob({ status: "muxing" });

		const shouldDownscale = job.settings.downscale && probe.height > 1080;
		const encodedDims = (await probeVideoDimensions(videoMkv!, signal)) || {
			width: shouldDownscale ? Math.round((probe.width * 1080) / probe.height / 2) * 2 : probe.width,
			height: shouldDownscale ? 1080 : probe.height,
		};

		const firstSortedLayout = audioStreams.length > 0 ? normalizeLayout(audioStreams[0]!.channelLayout, audioStreams[0]!.channels) : probe.audioLayout;
		const audioLabel = getAudioReplacementLabel(firstSortedLayout);
		const resTag = getResolutionTag(encodedDims.width, encodedDims.height);
		const videoCodecTag = skipVideoEncode ? "FFV1" : "AV1";
		const audioCodecTag = skipAudioEncode ? "Source" : audioLabel;
		const outputFilename = fitFilename(baseTitle, ` [${sourceTag}-${resTag}][${audioCodecTag}][${videoCodecTag}]-${config.organization}.mkv`);
		const finalOutput = join(tempDir, "final.mkv");

		const effectiveSourceTag = probe.priorSource ?? job.sourceLabel ?? releaseGroup;
		const discOrigin = job.discOrigin ?? probe.priorDisc ?? null;

		const priorSettings = decodePriorSettings(probe.priorRabbitSettings);
		const settingsCode = combineCumulativeCode(probe.priorRabbitSettings, priorSettings, job.settings);

		const xmlTags = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			"<Tags><Tag>",
			"<Targets><TargetTypeValue>50</TargetTypeValue></Targets>",
			//`<Simple><Name>TITLE</Name><String>${escapeXml(baseTitle)}</String></Simple>`,
			`<Simple><Name>ENCODED_BY</Name><String>${escapeXml(config.organization)}</String></Simple>`,

			"<Simple>",
			"<Name>RABBIT_ENCODER</Name>",
			`<Simple><Name>VERSION</Name><String>v${escapeXml(pkg.version)}</String></Simple>`,
			`<Simple><Name>SETTINGS</Name><String>${escapeXml(settingsCode)}</String></Simple>`,
			"</Simple>",

			"<Simple>",
			"<Name>LANGUAGE_DETECTOR</Name>",
			`<Simple><Name>VERSION</Name><String>${escapeXml(config.languageDetector.version || "unknown")}</String></Simple>`,
			"</Simple>",

			// Only when grain from a table was written into the video.
			...(filmGrainTablePath
				? [
						"<Simple>",
						"<Name>REGRAIN</Name>",
						`<Simple><Name>VERSION</Name><String>${escapeXml(config.regrain.version ? `v${config.regrain.version}` : "unknown")}</String></Simple>`,
						"</Simple>",
					]
				: []),

			// Only when HDR10+ metadata was written into the video.
			...(hdr10Plus
				? [
						"<Simple>",
						"<Name>RETONE</Name>",
						`<Simple><Name>VERSION</Name><String>${escapeXml(config.retone.version ? `v${config.retone.version}` : "unknown")}</String></Simple>`,
						"</Simple>",
					]
				: []),

			...(effectiveSourceTag ? [`<Simple><Name>SOURCE</Name><String>${escapeXml(effectiveSourceTag)}</String></Simple>`] : []),

			// Where on a disc the video came from, so its original can be remuxed again for film grain.
			...(discOrigin ? discOriginTagLines(discOrigin) : []),
			"</Tag></Tags>",
		].join("\n");

		const xmlPath = join(tempDir, "tags.xml");
		await Bun.write(xmlPath, xmlTags);

		setStep(S_MUX, { progress: 5, detail: "Preparing tracks" });

		const mkvArgs = ["mkvmerge", "-o", finalOutput, "--title", baseTitle, "--global-tags", xmlPath, "--no-audio", "--no-subtitles"];

		const vfrTimestamps = !cfrNormalized && existsSync(timecodesFile) && isTimecodesVFR(timecodesFile);
		if (vfrTimestamps) {
			const timecodeCount = countTimecodes(timecodesFile);
			const encodedFrames = await probeVideoFrameCount(videoMkv!, signal);
			if (encodedFrames === null) {
				Logger.warn("[mux] Could not count encoded frames. Applying source timecodes without verification.");
			} else if (encodedFrames !== timecodeCount && encodedFrames !== timecodeCount - 1) {
				Logger.warn(`[mux] VFR source: encoded video has ${encodedFrames} frames but the source has ${timecodeCount} timecodes. The video may be desynced.`);
			}
			mkvArgs.push("--timestamps", `0:${timecodesFile}`);
		}

		mkvArgs.push("--language", `0:${sanitizeLanguageTag(probe.videoLanguage, "video")}`);
		mkvArgs.push("--track-name", `0:${config.organization}`);
		mkvArgs.push("--original-flag", `0:${probe.videoOriginalFlag ? "1" : "0"}`);

		if (!encodedDims) {
			Logger.warn("[mux] Could not probe encoded dimensions. Leaving display dimensions unset (players will assume square pixels).");
		} else {
			const sar = picture.sar;
			const disp = computeDisplayDimensions(encodedDims.width, encodedDims.height, sar);
			if (!isPlausibleDar(disp.width, disp.height)) {
				Logger.warn(`[mux] Implausible DAR from source SAR ${sar.num}:${sar.den}. Falling back to square pixels.`);
				mkvArgs.push("--display-dimensions", `0:${encodedDims.width}x${encodedDims.height}`);
			} else {
				mkvArgs.push("--display-dimensions", `0:${disp.width}x${disp.height}`);
				Logger.info(
					`[mux] Display dimensions ${disp.width}x${disp.height} ` + `(coded ${encodedDims.width}x${encodedDims.height}, source SAR ${sar.num}:${sar.den})`,
				);
			}
		}

		mkvArgs.push(videoMkv!);

		if (!skipAudioEncode) {
			// Audio tracks
			const trackTypes = audioStreams.map((stream) => detectAudioTrackType(stream, audioDetect));
			const defaults = audioDefaults(audioStreams.map((stream, i) => ({ language: stream.language, trackType: trackTypes[i]! })));

			for (let i = 0; i < audioStreams.length; i++) {
				const stream = audioStreams[i]!;
				const trackType = trackTypes[i]!;
				const isDefault = defaults[i]!;

				if (stream.language) {
					mkvArgs.push("--language", `0:${sanitizeLanguageTag(stream.language, `audio idx ${stream.index}`)}`);
				}

				const audioName = audioTrackName(trackType, stream.title);
				mkvArgs.push("--track-name", `0:${audioName}`);
				mkvArgs.push("--default-track-flag", `0:${isDefault ? "1" : "0"}`);
				mkvArgs.push("--forced-display-flag", "0:0");
				mkvArgs.push("--original-flag", `0:${stream.isOriginal ? "1" : "0"}`);
				if (trackType === "commentary") mkvArgs.push("--commentary-flag", "0:1");
				if (trackType === "descriptive") mkvArgs.push("--visual-impaired-flag", "0:1");

				mkvArgs.push(encodedAudioFiles[i]!);
			}
		}

		if (!skipSubtitleProcessing) {
			if (subtitleStreams.length > 0 || translatedTracks.length > 0) {
				const orderedSubs = orderOutputSubtitles(
					plannedSubs.map((planned) => ({
						stream: planned.stream,
						emit: {
							language: planned.effectiveLang,
							trackName: planned.trackName,
							flagArgs: planned.flagArgs,
							file: planned.subFile,
						},
					})),
					translatedTracks.map((track) => ({
						sourceIndex: track.sourceIndex,
						emit: {
							language: track.language,
							trackName: track.trackName,
							flagArgs: track.flagArgs,
							file: track.file,
						},
					})),
					// A text track read from a dropped picture track is ordered like that picture track.
					[...subtitleStreams, ...droppedPictureStreams],
					(streams) =>
						sortSubtitleStreams(streams, {
							sourcePriority: job.settings.subtitleSourcePriority,
							fansubTiebreak: job.settings.subtitleFansubTiebreak,
							formatPriority: job.settings.subtitleFormatPriority,
							languagePriority: job.settings.subtitleLanguagePriority,
						}),
				);

				for (const outputSubtitle of orderedSubs) {
					if (!existsSync(outputSubtitle.file)) {
						Logger.warn(`[subtitle] Output file missing, skipping: ${outputSubtitle.file}`);
						continue;
					}

					mkvArgs.push("--language", `0:${sanitizeLanguageTag(outputSubtitle.language, `sub ${outputSubtitle.language}`)}`);
					mkvArgs.push("--track-name", `0:${outputSubtitle.trackName}`);
					mkvArgs.push(...outputSubtitle.flagArgs);

					if (job.settings.compressSubtitles) {
						// Be explicit in both directions so mkvmerge defaults cannot
						// override the threshold decision made during preparation.
						mkvArgs.push("--compression", zlibDecisions.get(outputSubtitle.file) ? "0:zlib" : "0:none");
					}

					mkvArgs.push(outputSubtitle.file);
				}
			} else {
				Logger.info("[subtitle] No subtitle streams found");
			}
		} else {
			Logger.info("[subtitle] subtitleProcessing=copy. Including source subtitles verbatim via mkvmerge passthrough.");
		}

		if (resolvedFaces.size > 0) {
			// The bold, italic and cut-down faces follow from the text every output track ends with.
			setStep(S_MUX, { progress: 3, detail: "Preparing fonts" });
			const finalAss = (file: string) => (extname(file).toLowerCase() === ".ass" && existsSync(file) ? readFileSync(file, "utf-8") : unstyledAssText.get(file));
			const texts = [...plannedSubs.map((planned) => planned.subFile), ...translatedTracks.map((track) => track.file)]
				.map(finalAss)
				.filter((text): text is string => text !== undefined);
			const built = await buildRabbitFaces({
				families: [...resolvedFaces.values()].map((base) => ({ family: base.family, base })),
				texts,
				subset: !!job.settings.subsetFonts,
				tempDir,
				signal,
			});
			checkCancelled();
			mkvArgs.push(...rabbitFaceArgs(built.faces));
			for (const face of built.faces) Logger.info(`[fonts] Injecting ${face.fileName} (${face.family})`);
		}

		if (sourceExt === ".mkv" || sourceExt === ".mks") {
			const safeSourceLink = join(tempDir, `source_ref${sourceExt}`);
			try {
				unlinkSync(safeSourceLink);
			} catch {}
			symlinkSync(sourcePath, safeSourceLink);

			const refFlags = ["--no-video", "--no-global-tags", "--no-track-tags"];
			if (!skipAudioEncode) refFlags.push("--no-audio");
			if (!skipSubtitleProcessing) refFlags.push("--no-subtitles");

			let attachmentsHandled = false;
			const shouldRewriteAttachments = !skipSubtitleProcessing && effectiveRemoveUnusedFonts;
			if (shouldRewriteAttachments) {
				const keptArgs = await buildKeptAttachmentArgs(safeSourceLink, sourceAttachmentUsedFonts, tempDir, effectiveRemoveUnusedFonts, signal);
				if (keptArgs !== null) {
					mkvArgs.push(...keptArgs);
					refFlags.push("--no-attachments");
					attachmentsHandled = true;
					const kept = keptArgs.filter((a) => a === "--attach-file").length;
					Logger.info(`[fonts] Re-attached ${kept} used attachment(s) from source; dropped the rest`);
				}
			}

			mkvArgs.push(...refFlags, safeSourceLink);

			const passes: string[] = ["chapters"];
			if (!attachmentsHandled) passes.push("fonts");
			if (skipAudioEncode) passes.push("audio");
			if (skipSubtitleProcessing) passes.push("subtitles");
			Logger.info(`[mux] Passthrough from source: ${passes.join(", ")}`);
		} else if (skipAudioEncode || skipSubtitleProcessing) {
			// mkvmerge can't reliably demux every container we accept as input
			// (flv/ts in particular), so route the requested streams through an
			// ffmpeg stream-copy into small intermediate MKVs first, then let
			// mkvmerge pull tracks from those the same way it would for a native
			// MKV source. Audio and subtitles are remuxed independently so an
			// unsupported subtitle codec (example mp4's mov_text has no Matroska
			// CodecID) can't also take audio passthrough down with it.
			const passes: string[] = [];

			if (skipAudioEncode) {
				const audioRef = join(tempDir, "source_ref_audio.mkv");
				const remuxRes = await run(["ffmpeg", "-y", "-i", sourcePath, "-map", "0:a?", "-map_metadata", "-1", "-map_chapters", "-1", "-c", "copy", audioRef], {
					signal: stageSignal,
				});
				if (remuxRes.code === 0 && existsSync(audioRef)) {
					mkvArgs.push("--no-video", "--no-subtitles", "--no-chapters", "--no-global-tags", "--no-track-tags", audioRef);
					passes.push("audio");
				} else {
					Logger.warn(`[mux] Could not copy audio from ${sourceExt} source: ${remuxRes.stderr || remuxRes.stdout}`);
				}
			}

			if (skipSubtitleProcessing) {
				const subsRef = join(tempDir, "source_ref_subs.mkv");
				const remuxRes = await run(["ffmpeg", "-y", "-i", sourcePath, "-map", "0:s?", "-map_metadata", "-1", "-map_chapters", "-1", "-c", "copy", subsRef], {
					signal: stageSignal,
				});
				if (remuxRes.code === 0 && existsSync(subsRef)) {
					mkvArgs.push("--no-video", "--no-audio", "--no-chapters", "--no-global-tags", "--no-track-tags", subsRef);
					passes.push("subtitles");
				} else {
					Logger.warn(
						`[mux] Could not copy subtitles from ${sourceExt} source (subtitle codec may be unsupported by Matroska): ` +
							`${remuxRes.stderr || remuxRes.stdout}`,
					);
				}
			}

			if (passes.length > 0) {
				Logger.info(`[mux] Passthrough from ${sourceExt} source via ffmpeg remux: ${passes.join(", ")}`);
			}
		}

		setStep(S_MUX, { progress: 10, detail: "Merging MKV" });

		const mergeRes = await run([mkvArgs[0]!, "--gui-mode", ...mkvArgs.slice(1)], {
			signal,
			onStdoutLine: (line) => {
				const percent = mkvtoolnixProgress(line);
				if (percent !== null) setStep(S_MUX, { progress: 10 + percent * 0.8, detail: "Merging MKV" });
			},
		});
		checkCancelled();
		if (mergeRes.code !== 0 && mergeRes.code !== 1) {
			throw new Error(`mkvmerge failed: ${mergeRes.stderr || mergeRes.stdout}`);
		}

		// mkvmerge sets the default duration from the most common gap in a timestamps file, rounded to the
		// millisecond, so a 23.976 fps source would be stated as 23.810 fps. Only that rounding is undone,
		// as a source without a stated rate gets one guessed by ffprobe that can be far from its frames.
		const defaultDuration = vfrTimestamps ? frameRateDefaultDuration(probe.videoFrameRate) : null;
		if (defaultDuration && Math.abs(defaultDuration / 1e6 - medianTimecodeGap(readTimecodes(timecodesFile))) < 1) {
			const res = await run(["mkvpropedit", finalOutput, "--edit", "track:v1", "--set", `default-duration=${defaultDuration}`], { signal });
			if (res.code !== 0 && res.code !== 1) Logger.warn(`[mux] Could not keep the source frame rate: ${(res.stderr || res.stdout).slice(-500)}`);
		}

		setStep(S_MUX, { progress: 90, detail: "Applying color metadata" });
		await applyColorMetadata(finalOutput, probe, signal, hdr10Plus?.measurement);
		setStep(S_MUX, { status: "done", progress: 100 });
		setStep(S_WRITE, { status: "active", progress: 0, detail: "Writing output" });
		updateJob({ status: "writing_output" });

		if (previewMode && sink) {
			const encodedClip = join(sink.dir, "encoded.mkv");
			await moveFileWithProgress(finalOutput, encodedClip, signal, (copied, total, finished, bytesPerSecond) => {
				setStep(S_WRITE, {
					progress: finished ? 99 : total > 0 ? Math.min(98, (copied / total) * 98) : 0,
					detail: formatTransferDetail("Writing preview", copied, total, bytesPerSecond),
				});
			});
			setStep(S_WRITE, { progress: 99, detail: "Capturing preview" });
			await sink.capture(encodedClip, "encode.png", burnModeForFirstSub(opts.precomputed?.subtitleStreams ?? probe.subtitleStreams));
			setStep(S_WRITE, { status: "done", progress: 100 });
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {}
			return;
		}

		const outputPath = await finalizeOutput(job, config, finalOutput, outputFilename, signal, (progress, detail) => {
			setStep(S_WRITE, { progress, detail });
		});

		const finalName = basename(outputPath);

		setStep(S_WRITE, { status: "done", progress: 100 });

		updateJob({
			status: "done",
			currentStage: "Complete",
			progress: 100,
			outputFilename: job.replaceSource ? finalName : job.relativePath ? `${job.relativePath}/${finalName}` : finalName,
			encodedFileSize: humanSize(statSync(outputPath).size),
			finishedAt: Date.now(),
		});

		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {}

		if (!job.replaceSource) {
			try {
				unlinkSync(job.inputPath);
			} catch {}
		}
	} catch (err: any) {
		Logger.error(err?.message);
		const failedStep = shownSteps().find((s) => s.status === "active");
		if (failedStep) failedStep.status = "error";

		if (err instanceof CancelledError) {
			updateJob({
				status: "cancelled",
				currentStage: "Cancelled",
				steps: shownSteps(),
			});
		} else {
			updateJob({
				status: "error",
				currentStage: "Failed",
				steps: shownSteps(),
				error: err?.message || String(err),
			});
		}

		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {}

		if (err instanceof CancelledError) throw err;
	}
}
