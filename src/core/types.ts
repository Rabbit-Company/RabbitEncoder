import type { NamingFormats } from "../bdmv/naming";
import type { DiscOrigin } from "../bdmv/disc-source";
import type { StillStyle } from "./still-style";

export type EncoderId = "svt-av1-essential" | "svt-av1-hdr" | "svt-av1-5fish" | "svt-av1-tritium";
export type EncoderQuality = "lower" | "low" | "medium" | "high" | "higher";
export type EncoderSpeed = "slower" | "slow" | "medium" | "fast" | "faster";
export type Booster = "auto-boost-essential" | "rabbit-boost";
export type DenoiseLevel = "off" | "light" | "medium" | "heavy" | "auto";
export type DebandLevel = "off" | "light" | "medium" | "heavy";

export type EncodeMode = "full" | "preview";
export type VideoEncodeMode = "av1" | "off";
/** How much of the video regrain measures: every frame, or the first frames of every 48 frame period. */
export const FILM_GRAIN_SAMPLINGS = ["all", "half", "quarter", "eighth"] as const;
export type FilmGrainSampling = (typeof FILM_GRAIN_SAMPLINGS)[number];
export const FILM_GRAIN_RANGES = ["representative", "full"] as const;
/** Kind of subtitle track a batch translation reads from. "any" takes the best text track in the language. */
export const TRANSLATE_SOURCE_TYPES = ["full", "honorifics", "sdh", "any"] as const;
export type TranslateSourceType = (typeof TRANSLATE_SOURCE_TYPES)[number];
export interface TranslateSourceMatch {
	language: string;
	type: TranslateSourceType;
}
export const SUBTITLE_HEARING_IMPAIRED_PREFERENCES = ["avoid", "prefer", "any"] as const;
export type SubtitleHearingImpairedPreference = (typeof SUBTITLE_HEARING_IMPAIRED_PREFERENCES)[number];
export type FilmGrainRange = (typeof FILM_GRAIN_RANGES)[number];
/** How large synthetic grain is: single pixels, film grain, or clumps a few pixels wide. */
export const FILM_GRAIN_SIZES = ["fine", "medium", "coarse"] as const;
export type FilmGrainSize = (typeof FILM_GRAIN_SIZES)[number];
/** How the strength of synthetic grain is given: as a deviation, or as the sensor noise of a camera at an ISO. */
export const FILM_GRAIN_SYNTHETIC_MODES = ["strength", "iso"] as const;
export type FilmGrainSyntheticMode = (typeof FILM_GRAIN_SYNTHETIC_MODES)[number];
export type AudioEncodeMode = "opus" | "copy";
export type SubtitleProcessingMode = "full" | "copy" | "translate";

export type CropMode = "off" | "auto";

export type AudioTrackType = "main" | "commentary" | "descriptive" | "karaoke";
export type AudioCodecPriority = "lossless-first" | "smallest-first";

export type SubtitleBurnMode = "text" | "bitmap" | "none";

export type SubtitleLangDetectMode = "enabled" | "und-only" | "disabled";
export type SubtitleSourcePriority = "official-first" | "fansub-first";
export type SubtitleFansubTiebreak = "alphabetical" | "source-order";
export type SubtitleFormatPriority = "text-first" | "picture-first";

export interface SourceTrackPlan {
	subtitleStreams: SubtitleStreamInfo[];
	audioStreams: AudioStreamInfo[];
}

export interface PreviewFrameSink {
	/** Absolute dir for this sample's artifacts (source.png, encode.png, vs_*.png, prepare.png, encoded.mkv, source_clip.mkv). */
	dir: string;
	/** Seconds into the clip to grab stills (usually window/2). */
	frameOffsetSec: number;
	/** Color-aware still extractor (closure supplied by the preview driver). Non-fatal on failure. */
	capture(inputPath: string, outName: string, burnSubs: SubtitleBurnMode): Promise<void>;
	/** Set by the encoder to the crop it applied, so the source can be scored with the same picture. */
	crop?: PreviewCrop;
}

export interface PreviewCrop {
	x: number;
	y: number;
	w: number;
	h: number;
}

export type PreviewMetricName = "ssimulacra2" | "xpsnr" | "vmaf";

export interface PreviewMetricSummary {
	mean: number;
	/** 5th percentile, the score the worst 5% of frames fall below. */
	p5: number;
	min: number;
	minFrame: number;
	count: number;
}

export interface EncodeJobOptions {
	mode?: EncodeMode;
	/** Skip whole-source detection; use these decisions instead. */
	precomputed?: SourceTrackPlan;
	/** Preview-only artifact sink. Presence implies preview mode. */
	preview?: PreviewFrameSink;
	/** Where a preview clip starts in its source video, in seconds. */
	clipStartSeconds?: number;
}

/**
 * Backend used for the nlmeans denoise filter.
 *
 *   - "cpu"    : never use GPU; run nlmeans on CPU.
 *   - "auto"   : probe Vulkan first, then OpenCL; fall back to CPU.
 *   - "vulkan" : use nlmeans_vulkan (falls back to CPU if probe fails).
 *   - "opencl" : use nlmeans_opencl (falls back to CPU if probe fails).
 */
export type DenoiseBackend = "cpu" | "auto" | "vulkan" | "opencl";

export type GpuBackend = "auto" | "vulkan" | "opencl";

/**
 * Which denoiser runs when denoise is enabled.
 *
 *   - "nlmeans"        : FFmpeg nlmeans (CPU / OpenCL / Vulkan, see DenoiseBackend).
 *   - "avd-nlmeans"    : av-denoise fast NLMeans. GPU only.
 *   - "avd-nlmeans-hq" : av-denoise NLMeans-HQ, measures the noise level itself. GPU only.
 *   - "avd-nl4d"       : av-denoise NL4D spatio-temporal denoiser. GPU only.
 *   - "rabbit-denoise" : rabbit-denoise film grain denoiser, measures the grain itself. GPU, or CPU when none works.
 *
 * Every engine but nlmeans is a separate program that runs as its own pass.
 */
export type DenoiseEngine = "nlmeans" | "avd-nlmeans" | "avd-nlmeans-hq" | "avd-nl4d" | "rabbit-denoise";
export type AvdEngine = Exclude<DenoiseEngine, "nlmeans">;
export type AvdPreset = "veryfast" | "fast" | "base" | "slow" | "veryslow";

/** One strength value per denoise level. */
export interface AvdLevelStrengths {
	light: number;
	medium: number;
	heavy: number;
}

/** The engines that measure the source's noise and set their own strength. */
export type AvdSelfTuningEngine = "avd-nlmeans-hq" | "avd-nl4d" | "rabbit-denoise";

/** Where rabbit-denoise runs: the GPU when one works and the CPU otherwise, or only one of them. */
export type RabbitDevice = "auto" | "gpu" | "cpu";

/**
 * rabbit-denoise options besides its strength scale, which is AvdParams.scales["rabbit-denoise"].
 * Each matches the rabbit-denoise option of the same name. Values equal to the defaults are not passed.
 */
export interface RabbitDenoiseParams {
	device: RabbitDevice;
	chromaScale: number;
	lambda: number;
	/** Return the first stage's result and skip the second. */
	basic: boolean;
	step: number;
	temporalRadius: number;
	searchRadius: number;
	matchesPerFrame: number;
	minShift: number;
	groupSize: number;
	matchLimit: number;
	wienerMatchLimit: number;
	/** null lets rabbit-denoise choose: 1 with motion fields, 3 without. */
	followRadius: number | null;
	/** null uses followRadius. */
	wienerFollowRadius: number | null;
	motionRange: number;
	/** Follow patches with motion fields. */
	motion: boolean;
	/** Cap the grain measured between frames by the grain measured in single frames. */
	singleFrameCap: boolean;
	/** Match chroma blocks on luma when measuring chroma grain. */
	lumaGuidedChroma: boolean;
}

/** Parameters for the denoisers that run as programs of their own: av-denoise and rabbit-denoise. */
export interface AvdParams {
	/** av-denoise --preset, the speed/quality ladder (mainly the temporal window). Not used by avd-nl4d. */
	preset: AvdPreset;
	/** avd-nlmeans --strength per denoise level (same scale as FFmpeg nlmeans). */
	nlmeansStrength: AvdLevelStrengths;
	/**
	 * Multiplier on what the self-tuning engines measure: --hq-sigma-scale for avd-nlmeans-hq,
	 * --lambda-ht-scale for avd-nl4d, --sigma-scale for rabbit-denoise. One value for every denoise level, because the engine already
	 * adapts its strength to each scene. 1.0 trusts the measurement.
	 */
	scales: Record<AvdSelfTuningEngine, number>;
	/** rabbit-denoise's other options. Missing on settings saved before they existed. */
	rabbit: RabbitDenoiseParams;
}

export type JobStatus =
	"queued" | "staging_source" | "probing" | "encoding_video" | "encoding_audio" | "muxing" | "writing_output" | "done" | "error" | "cancelled";

export const MEDIA_EXTENSIONS = new Set([".mp4", ".mkv", ".avi", ".webm", ".flv", ".ts", ".mov"]);

export interface AudioChannelBitrates {
	mono: number;
	stereo: number;
	"2.1": number;
	"3.0": number;
	"3.1": number;
	"4.0": number;
	"4.1": number;
	"5.0": number;
	"5.1": number;
	"6.0": number;
	"6.1": number;
	"7.0": number;
	"7.1": number;
	"7.1.4": number;
}

export interface AutoDenoiseThresholds {
	light: number;
	medium: number;
	heavy: number;
}

/**
 * Which signal auto-denoise uses to classify scenes into light/medium/heavy:
 *   - "noise"   : bit-plane noise reading (bitplanenoise=bitplane=4). Good for
 *                 classic sensor/film grain; can under-score structured VFX
 *                 texture overlays that are expensive but not "random".
 *   - "bitrate" : each scene's source bitrate relative to the file's own
 *                 median. Directly targets "this costs a lot of bits" instead
 *                 of a noise proxy, at the cost of not knowing WHY a scene is
 *                 expensive (grain vs. legitimate motion/detail).
 *   - "grain"   : the grain rabbit-denoise analyze measures in each scene, as
 *                 the deviation of the luma grain on a 0 to 255 scale,
 *                 whatever the bit depth. It is measured on single frames and
 *                 between frames, so neither texture nor motion reads as
 *                 grain. Clean anime reads below 1, grainy openings 3 and more.
 */
export type AutoDenoiseMetric = "noise" | "bitrate" | "grain";

/** One range of the denoise plan actually applied to a job's encode. */
export interface AutoDenoiseAppliedRange {
	start: number;
	end: number;
	level: "light" | "medium" | "heavy";
}

/**
 * Parameters for FFmpeg's nlmeans / nlmeans_opencl / nlmeans_vulkan filter.
 *
 *   s : denoising strength    [1.0 – 30.0]
 *   p : patch size (odd)      [0 – 99]
 *   r : research size (odd)   [0 – 99]
 */
export interface NlmeansParams {
	s: number;
	p: number;
	r: number;
}

export interface NlmeansLevelParams {
	light: NlmeansParams;
	medium: NlmeansParams;
	heavy: NlmeansParams;
}

/**
 * Parameters for FFmpeg's gradfun deband filter.
 *
 *   strength : max change per pixel / flatness threshold [0.51 – 64]
 *   radius   : neighbourhood size                        [8 – 32]
 */
export interface GradfunParams {
	strength: number;
	radius: number;
}

export interface GradfunLevelParams {
	light: GradfunParams;
	medium: GradfunParams;
	heavy: GradfunParams;
}

export interface JobSettings {
	encoder: EncoderId;
	/** Auto-Boost-Essential uses manualCrf and manualPreset instead of quality and finalSpeed. */
	manualQuality: boolean;
	manualCrf: number;
	manualPreset: number;
	customEncoderParams: string;
	filmGrainTablePath: string;
	filmGrainSampling: FilmGrainSampling;
	/** Missing on older saved settings, which measured the full video. */
	filmGrainRange?: FilmGrainRange;
	/** Measure the grain Rabbit's own denoiser removes and write it back into the encode. */
	filmGrainRestore?: boolean;
	/** Put back only enough of the measured grain to hide banding. */
	filmGrainJustEnough?: boolean;
	/** Keep each table entry's seed on every frame, so the grain pattern stands still. */
	filmGrainStatic?: boolean;
	/** Synthetic grain deviation on a 0 to 255 scale, used when no measured table applies. 0 turns it off. */
	filmGrainSyntheticStrength?: number;
	filmGrainSyntheticSize?: FilmGrainSize;
	/** Synthetic chroma grain deviation on a 0 to 255 scale. */
	filmGrainSyntheticChroma?: number;
	/** Missing on settings saved before ISO grain, which gave a strength. */
	filmGrainSyntheticMode?: FilmGrainSyntheticMode;
	/** Camera sensor noise at this ISO, for the video's frame size. 0 turns it off. */
	filmGrainSyntheticIso?: number;
	videoEncode: VideoEncodeMode;
	audioEncode: AudioEncodeMode;
	subtitleProcessing: SubtitleProcessingMode;
	quality: EncoderQuality;
	finalSpeed: EncoderSpeed;
	audioBitrates: AudioChannelBitrates;
	crop: CropMode;
	cropLimit: number;
	denoise: DenoiseLevel;
	/** Which signal auto-denoise uses to classify scenes. See AutoDenoiseMetric. */
	autoDenoiseMetric: AutoDenoiseMetric;
	autoDenoiseThresholds: AutoDenoiseThresholds;
	/** Thresholds used when autoDenoiseMetric is "bitrate" (ratio vs. the file's own median bitrate, not 0-1). */
	autoDenoiseBitrateThresholds: AutoDenoiseThresholds;
	/** Thresholds used when autoDenoiseMetric is "grain" (grain deviation on a 0 to 255 scale, as rabbit-denoise analyze measures it). */
	autoDenoiseGrainThresholds: AutoDenoiseThresholds;
	/** Filter parameters used for nlmeans at each level. */
	nlmeansParams: NlmeansLevelParams;
	/** Filter parameters used for gradfun at each level. */
	gradfunParams: GradfunLevelParams;
	/** Which denoiser to use. The av-denoise engines ignore denoiseBackend / gpuDevice / nlmeansParams. */
	denoiseEngine: DenoiseEngine;
	/** Preset, strengths and scales for the av-denoise engines. */
	avdParams: AvdParams;
	/** av-denoise --device spec ("default", "discrete:0", "integrated:0", ...). */
	avdDevice: string;
	/** Backend selection for nlmeans. "cpu" forces CPU; the others may fall back. */
	denoiseBackend: DenoiseBackend;
	/** Device id for vulkan/opencl backends (e.g. "0" / "0.0"); ignored for cpu. */
	gpuDevice: string;
	deband: DebandLevel;
	downscale: boolean;
	/** Measure HDR10+ metadata and write it into AV1 encodes of PQ sources, with the scenes of a Dolby Vision source. */
	hdr10Plus?: boolean;
	skipBoosting: boolean;
	/** Which tool sets a CRF per scene for SVT-AV1-Essential. */
	booster: Booster;
	/** Rabbit Boost also scores each sampled frame with dark areas brightened, and keeps the lower score. */
	boostDarkAware: boolean;
	/** Highest video bitrate in Mb/s, 0 for none. Rabbit Boost raises the CRF of scenes over it, and both boosters pass it as --mbr. */
	maxBitrateMbps: number;
	noPhaseInv: boolean;
	dedupeSubtitles: boolean;
	keepBestAudioChannelsOnly: boolean;
	removeCommentaryAudio: boolean;
	/** Drop audio-description / visually-impaired tracks. */
	removeDescriptiveAudio: boolean;
	/** Drop karaoke / off-vocal / instrumental tracks. */
	removeKaraokeAudio: boolean;
	/** Drop "compatibility" downmix tracks. Default true (current behavior). */
	dropCompatibilityAudio: boolean;
	/** Dedupe winner preference: keep lossless+highest-bitrate, or smallest. */
	audioCodecPriority: AudioCodecPriority;
	/** Prefer uncensored audio when deduping/sorting. */
	preferUncensoredAudio: boolean;
	/** Enable audio dedupe at all. When false, every selected track is kept. */
	dedupeAudio: boolean;
	/** Ordered language priority for audio. "*" = the rest, alphabetically. */
	audioLanguagePriority: string[];
	/** No longer used: encodes and the audio tools always write clean names. Kept so older settings and settings codes still load. */
	renameAudioTracks: boolean;
	/** Title-regex classification toggles. */
	detectCommentaryAudio: boolean;
	detectDescriptiveAudio: boolean;
	detectKaraokeAudio: boolean;
	audioLanguages: string[];
	subtitleLanguages: string[];
	/** Language detector mode for subtitle tracks. */
	subtitleLangDetect: SubtitleLangDetectMode;
	/** Minimum language-detector confidence (0–1) required to relabel a track. */
	subtitleLangDetectConfidence: number;
	/** Reclassify low-dialogue / sign-styled "full" tracks as Signs & Songs. */
	detectSignsSongs: boolean;
	/** Reclassify tracks with many SDH markers as SDH. */
	detectSDH: boolean;
	/** Reclassify the most honorific-dense English full track as Honorifics. */
	detectHonorifics: boolean;
	/** Official (BD/streaming) tracks above fansubs, or fansubs first. */
	subtitleSourcePriority: SubtitleSourcePriority;
	/** Within fansubs: alphabetical, or keep original source track order. */
	subtitleFansubTiebreak: SubtitleFansubTiebreak;
	/** Prefer text-based (SRT/ASS) or picture-based (PGS/VOBSUB) tracks. */
	subtitleFormatPriority: SubtitleFormatPriority;
	/** Drop all bitmap (PGS/VOBSUB) subtitle tracks. */
	dropPictureSubtitles: boolean;
	/** Dedupe ignores codec (1 per lang+type). When false, keep 1 text + 1 picture. */
	dedupeAcrossFormat: boolean;
	/** Rewrite subtitle track names to the clean format. When false, keep originals. */
	renameSubtitleTracks: boolean;
	/** Compress subtitle tracks with zlib in the final mux. Default off. */
	compressSubtitles: boolean;
	/** Only compress a track if zlib shrinks it by at least this percent (0 = "never larger"). */
	compressSubtitlesMinSavings: number;
	/** Ordered language priority for subtitles. "*" = the rest, alphabetically. */
	subtitleLanguagePriority: string[];
	/** Drop SDH subtitle tracks. */
	removeSDHSubtitles: boolean;
	/** Drop commentary subtitle tracks. */
	removeCommentarySubtitles: boolean;
	/** Drop forced / Signs & Songs subtitle tracks. */
	removeForcedSignsSongs: boolean;
	/** Drop storyboard subtitle tracks. */
	removeStoryboardSubtitles: boolean;
	/** Drop honorifics subtitle tracks. */
	removeHonorificsSubtitles: boolean;
	/** ASS sign-style line ratio to reclassify a full track as Signs & Songs. */
	signsSongsStyleRatio: number;
	/** Low-dialogue ratio vs the largest full track to reclassify as Signs & Songs. */
	signsSongsLineRatio: number;
	/** SDH-marker ratio to reclassify a track as SDH. */
	sdhRatioThreshold: number;
	/** Minimum dialogue line count before SDH reclassification applies. */
	sdhMinLines: number;
	/** Minimum honorific suffix count to flag a track as Honorifics. */
	honorificsMinCount: number;
	/** Multiplier vs the leanest track required to flag Honorifics. */
	honorificsRatio: number;
	/** Relabel JP→EN / bitmap fallback when no English full track is found. */
	assumeMislabeledTracks: boolean;
	/** Convert every SRT subtitle track to ASS styled per `subtitleStyle`. Default off. */
	convertSrtToAss: boolean;
	/** Replace the dialogue-style font of existing ASS tracks with `subtitleStyle.fontName`. Default off. */
	restyleAssFont: boolean;
	/** Detected track types `restyleAssFont` applies to. */
	assRestyleTargets: string[];
	/** Drop attachment fonts not referenced by any surviving ASS subtitle. Default off. */
	removeUnusedFonts: boolean;
	/** Cut the font group faces Rabbit attaches down to the characters the subtitles use. Default off. */
	subsetFonts?: boolean;
	/** Selected font group (folder label under the user fonts dir). */
	fontGroup: string;
	// Subtitle translation
	/** Master switch: translate missing target languages via an LLM API. */
	translateSubtitles: boolean;
	/** API wire format. "openai" = any OpenAI-compatible endpoint (incl. local servers). Default "openai". */
	translateProvider: "openai" | "anthropic";
	/** API base URL, e.g. "http://localhost:11434/v1", "https://api.openai.com/v1", "https://api.anthropic.com". */
	translateBaseUrl: string;
	/** Model id, free text, e.g. "gpt-4o-mini", "qwen2.5:14b", "claude-sonnet-4-6". Must be an instruct/chat model. */
	translateModel: string;
	/** API key. Empty for local servers that don't require one. */
	translateApiKey: string;
	/** Languages to ensure exist (ISO-639-2 or -1, e.g. ["eng","deu","fra","slv"]). */
	translateTargetLanguages: string[];
	/** Dialogs sent to the model per request. Lower = better context, slower. */
	translateBatchSize: number;
	/** Also translate sign/song lines (keeps signs consistent in the target track). */
	translateSignsSongs: boolean;
	/** Per-request timeout, ms. */
	translateTimeoutMs: number;
	/** Max output tokens per request (cloud providers). Default 8192. */
	translateMaxTokens?: number;
	/** Model reasoning: "auto" turns it off for api.deepseek.com, "off" always sends thinking disabled, "on" leaves the provider default. */
	translateThinking?: "auto" | "off" | "on";
	/** Max concurrent in-flight llm requests (all languages + chunks). Default 1. */
	translateConcurrency?: number;
	/** Already translated lines sent with each request for continuity. 0 turns it off. Default 10. */
	translateContextLines?: number;
	/** Build and reuse per-series notes (characters, genders, forms of address, terms). Default true. */
	translateSeriesNotes?: boolean;
	/** Other subtitle languages in the same file sent as hints for gender and formality, matched by timing (e.g. ["rus"]). */
	translateReferenceLanguages?: string[];
	/** May translation overlap the video encode? "auto" overlaps only when llm is NOT on a loopback address. Default "auto". */
	translateDuringEncode?: "auto" | "always" | "never";
	/** Translate-only pipeline: source subtitle stream index, or "auto" = first full text track. */
	translateSourceTrack: number | "auto";
	/** Translate-only pipeline: pick the source by language and kind instead of index, so one choice fits a whole season. */
	translateSourceMatch?: TranslateSourceMatch;
	// Subtitle download
	/** Languages to download when the file lacks them (ISO 639-2 or -1). Empty uses the translation targets. */
	subtitleDownloadLanguages?: string[];
	/** OpenSubtitles.com account. Downloads count against its daily quota. */
	openSubtitlesUsername?: string;
	openSubtitlesPassword?: string;
	/** SubDL API key, searched next to OpenSubtitles when set. */
	subdlApiKey?: string;
	/** Most subtitles downloaded and tested per language. Cached files do not count. Default 2. */
	subtitleDownloadMaxTries?: number;
	/** Lowest rating (0 to 100) a subtitle needs to be used. Default 60. */
	subtitleDownloadMinScore?: number;
	/** Sources or groups, such as CR then NF, tried and picked first when they rate above the minimum. */
	subtitleDownloadPreferredSources?: string[];
	/** Hearing impaired subtitles: "avoid" (default), "prefer" or "any". */
	subtitleDownloadHearingImpaired?: SubtitleHearingImpairedPreference;
	/** Also consider machine and AI translated subtitles. Default false. */
	subtitleDownloadAllowMachine?: boolean;
	/** When translating, first download the missing languages from OpenSubtitles. Needs an API key. Default true. */
	subtitleDownloadBeforeTranslate?: boolean;
	/** Translate the languages no good subtitle was found for with the AI provider. Default true. */
	subtitleDownloadAiFallback?: boolean;
	/** Also download this many of the most used languages (0, 10, 20 or 30), one try each and only while enough quota is left. Default 0. */
	subtitleDownloadExtraLanguages?: number;
	// Picture subtitle OCR
	/** Convert PGS or VobSub picture subtitles to text tracks with a vision model. Default false. */
	ocrPictureSubtitles?: boolean;
	/** API wire format of the OCR model. Default "openai". */
	ocrProvider?: "openai" | "anthropic";
	/** API base URL, e.g. "http://localhost:8000/v1" for vLLM. */
	ocrBaseUrl?: string;
	/** Vision model id, e.g. "datalab-to/surya-ocr-2" or "gpt-4o-mini". */
	ocrModel?: string;
	ocrApiKey?: string;
	/** Subtitle images read at the same time. Default 4. */
	ocrConcurrency?: number;
	/**
	 * Ordered list of VapourSynth filter passes to apply during the prepare
	 * stage, before the FFmpeg -vf chain. Each entry references a preset by
	 * namespaced id ("stock:finedehalo" or "user:my_dehalo"), selects an
	 * active level, and stores per-level param values.
	 */
	vsFilters: VsFilterEntry[];
}

export interface AudioStreamInfo {
	index: number;
	channels: number;
	channelLayout: string;
	language?: string;
	title?: string;
	codec?: string;
	bitrate?: number;
	delayMs: number;
	isOriginal?: boolean;
}

export interface SubtitleStreamInfo {
	index: number;
	codec: string;
	/** BCP47 or ISO 639-2 */
	language?: string;
	title?: string;
	isForced?: boolean;
	isDefault?: boolean;
	isHearingImpaired?: boolean;
	isOriginal?: boolean;
	/** Set only when Signs & Songs was inferred from content rather than source metadata. */
	signsSongsDetected?: boolean;
}

export interface ProbeResult {
	filename: string;
	width: number;
	height: number;
	/** Matroska pixel crop of the video track. ffmpeg applies it when decoding, so its frames are smaller than width and height. */
	containerCrop?: { top: number; bottom: number; left: number; right: number };
	videoCodec: string;
	displayAspectRatio: string;
	sampleAspectRatio: string;
	duration: number;
	audioLayout: string;
	audioChannels: number;
	audioStreams: AudioStreamInfo[];
	subtitleStreams: SubtitleStreamInfo[];
	isHDR: boolean;
	hasHDR10Plus: boolean;
	hasDolbyVision: boolean;
	transferCharacteristics: string;
	colorPrimaries: string;
	matrixCoefficients: string;
	colorRange: string;
	maxCLL: string;
	maxFALL: string;
	masteringDisplay: string;
	masteringLuminance: string;
	videoStreamIndex: number;
	videoFrameRate: string;
	videoStreamFps: number;
	videoDisplayFps: number;
	videoLanguage: string;
	videoOriginalFlag: boolean;
	isFrameRateMismatch: boolean;
	priorSource: string | null;
	/** The disc range an earlier encode recorded. */
	priorDisc?: DiscOrigin | null;
	priorRabbitSettings: string | null;
	priorRabbitVersion: string | null;
	priorEncodedBy: string | null;
}

export interface JobStep {
	label: string;
	status: "pending" | "active" | "done" | "error";
	progress: number;
	detail?: string;
	startedAt?: number;
	finishedAt?: number;
	/** Time left in ms as measured by the pipeline at etaAt, for steps whose progress jumps between phases. */
	etaMs?: number;
	etaAt?: number;
}

export type JobKind = "encode" | "repair" | "hdr" | "grain" | "subtitles" | "audio" | "disc";

/** One episode or extra of a Blu-ray disc, remuxed from its playlist and then queued to encode. */
export interface DiscPlan {
	/** The folder that holds BDMV. */
	discPath: string;
	/** Playlist number, "00002". */
	playlist: string;
	/** Range on the playlist's timeline in seconds. The whole playlist when it spans all of it. */
	start: number;
	end: number;
	/** Length of the whole playlist in seconds. */
	duration: number;
	/** The encode's file name and folder under the output folder. */
	filename: string;
	relativePath: string;
	/** The output folder or a library folder the encode goes into, when not the output folder. */
	outputRoot?: string;
	/** The name the encode keeps before its tags, as the naming format made it. */
	outputTitle?: string;
	/** Write the remux itself under `filename`, tagged with where it came from, and queue no encode. */
	remuxOnly?: boolean;
}

/** An audio track of another release to add to a video, synced to it by the audio both share. */
export interface ReleaseAudioAddition {
	/** Index into the plan's `sources`. */
	sourceIndex: number;
	trackId: number;
	language: string;
	trackName: string;
	isOriginal: boolean;
	isCommentary: boolean;
	isVisualImpaired: boolean;
	isHearingImpaired: boolean;
	/** Audio tracks of the target this one replaces, by mkvmerge track ID. They stay when this track cannot be synced. */
	replaces: number[];
}

/** One audio track a video keeps, in the order it ends up in. */
export interface AudioTracksPlanTrack {
	trackId: number;
	/** Copied as it is, or encoded to Opus at `bitrate` kbps. */
	action: "copy" | "encode";
	bitrate: number;
	language: string;
	trackName: string;
	isDefault: boolean;
	isOriginal: boolean;
	isCommentary: boolean;
	isVisualImpaired: boolean;
	isHearingImpaired: boolean;
	/** Lined up with this audio track of the video when the job runs, by the audio both have. */
	syncTo?: number;
	/** Moved by this map, as a timing check found it. Wins over `syncTo`. */
	syncMap?: SubtitleTimeMap;
	/** Parts of the track left out when it is moved by `syncMap`, in its own time. */
	syncRemoved?: Array<{ startMs: number; endMs: number }>;
}

/** Redoes the audio of a video as an encode would: tracks left out are removed, the rest are copied or encoded and reordered. */
export interface AudioTracksPlan {
	targetPath: string;
	tracks: AudioTracksPlanTrack[];
	replaceTarget: boolean;
	/** Nothing but the timing of tracks changes, so a video whose tracks already line up is left as it is. */
	onlySync?: boolean;
}

/**
 * - `reference`: the track the others are compared with, taken as correct.
 * - `synced`: it lines up with the reference.
 * - `off`: it does not, and moving it by `map` lines it up.
 * - `unsure`: its audio does not match the reference well enough to tell.
 */
export type AudioTimingStatus = "reference" | "synced" | "off" | "unsure";

export interface AudioTimingTrack {
	/** The mkvmerge track ID. */
	id: number;
	language: string;
	title: string;
	format: string;
	status: AudioTimingStatus;
	/** How to move the track to line up with the reference, when it is off. */
	map?: SubtitleTimeMap;
	/** Parts of the track the reference does not have, in the track's own time. */
	removed?: Array<{ startMs: number; endMs: number }>;
	/** How well the track matches the reference, 0 to 1, as it is and after moving it. */
	matchBefore?: number;
	matchAfter?: number;
	note?: string;
}

export interface AudioTimingFile {
	path: string;
	/** Audio tracks, empty when the video has fewer than two. */
	tracks: AudioTimingTrack[];
	/** Why another track was used when a reference language was asked for. */
	referenceNote?: string;
	error?: string;
}

/** The track taken as correct: track `trackId`, else the first one of `language`, else the first audio track. */
export interface AudioTimingReference {
	trackId?: number;
	language?: string;
}

export interface AudioTimingSync {
	files: Array<{ path: string; tracks: Array<{ trackId: number; map: SubtitleTimeMap; removed?: Array<{ startMs: number; endMs: number }> }> }>;
	replaceTarget: boolean;
}

/** Adds audio tracks from other releases to a video, and removes the ones they replace. */
export interface ReleaseAudioPlan {
	targetPath: string;
	sources: string[];
	additions: ReleaseAudioAddition[];
	replaceTarget: boolean;
	/** Encode added tracks to Opus, and order, name and flag all audio, as an encode does with the job's settings. */
	applySettings?: boolean;
	/** What the user says audio tracks of this language tag and name are, in the video and the releases. */
	mappings?: ReleaseAudioMapping[];
}

/**
 * What the user says an audio track is, for every track of this language tag
 * and name. kind "ignore" leaves the track out of the grid. as replaces its
 * language tag, such as "ja" for an English dub tagged Japanese.
 */
export interface ReleaseAudioMapping {
	language: string;
	title: string;
	kind?: AudioTrackType | "ignore";
	as?: string;
}

/** What an HDR job does with HDR10+ metadata: keep it, remove it, measure it from the video, measure it with
 * the scenes of a Dolby Vision original, or take it from a file. */
export type HdrPlusAction = "keep" | "remove" | "measure" | "dolby-vision" | "file";
export type HdrStaticAction = "keep" | "remove" | "set";
export type HdrMasteringPrimaries = "p3" | "bt2020";

/** Changes to the HDR metadata of an AV1 MKV, made without re-encoding and written over the file. */
/** A subtitle file to add to a video as a new track. */
export interface SubtitleAddTrack {
	file: string;
	/** MKV language tag. */
	language: string;
	trackName: string;
	hearingImpaired: boolean;
	/** Local subtitle file whose timing must be checked against the target video before muxing. */
	syncToVideo?: boolean;
	/** One of the most used languages, which is never made the default track. */
	extra?: boolean;
	/** Kind of subtitle, for styling and naming. Defaults to full, or SDH when hearing impaired. */
	trackType?: string;
	/** Read from a picture track, whose forced and original flags it keeps. It is never the default. */
	fromPicture?: boolean;
	forced?: boolean;
	original?: boolean;
	/** The default of its language, as no track the video keeps is. Decided when the job runs. */
	isDefault?: boolean;
}

/** Picture subtitle tracks to read with OCR before muxing. */
export interface SubtitleOcrRequest {
	/** Convert the OCR text to styled ASS for this job, regardless of the global SRT setting. */
	convertToAss?: boolean;
	/** Original to read the picture tracks from, when the video itself no longer has them. Its timing is checked against the video. */
	sourcePath?: string;
	/** Stream indexes to read. Without them, every picture track with no text track in its language and kind. */
	streams?: number[];
	/** With `streams` absent, only these languages. Empty means all. */
	languages?: string[];
	/** Remove the picture tracks that were read. Only for tracks of the video itself. */
	removePictures?: boolean;
}

/** Adds subtitle files to a video without touching its other tracks. */
export interface SubtitleAddPlan {
	targetPath: string;
	/** Folder holding the files of `tracks` and `fonts`, removed once the job ends. */
	workDir: string;
	tracks: SubtitleAddTrack[];
	ocr?: SubtitleOcrRequest;
	/** Fonts the added tracks use, attached unless the video already has a font by one of their names. */
	fonts?: SubtitleAddFont[];
}

export interface SubtitleAddFont {
	file: string;
	/** Attachment name. */
	fileName: string;
	/** Normalized family, full and PostScript names. */
	names: string[];
}

/** Where a font that imported subtitle files use comes from. */
export type SubtitleFileFontStatus = "attached" | "folder" | "uploaded" | "replaced" | "missing";

export interface SubtitleFileFont {
	/** As the subtitles write it. */
	name: string;
	status: SubtitleFileFontStatus;
	/** Subtitle files using it. */
	usedBy: number;
	/** Paired videos that need it and do not have it attached, when no folder or uploaded font covers it. */
	missingIn: string[];
	/** Comes with Windows, so players there have it and others often do not. */
	windows?: boolean;
}

export interface SubtitleFileFontSource {
	path: string;
	fileName: string;
	family: string;
	names: string[];
	/** An uploaded font renamed to the name the subtitles use. */
	renamedFrom?: string;
}

export interface SubtitleFilesPair extends RepairPairSuggestion {
	/** Subtitle languages the video already has. */
	existingLanguages: string[];
}

export interface SubtitleFilesScan {
	targetDir: string;
	subtitleDir: string;
	pairs: SubtitleFilesPair[];
	unmatchedSubtitles: string[];
	/** Read from the file and folder names, such as [Rus]. */
	language: string | null;
	/** The subtitle folder name without its language tag. */
	credit: string;
	folderFonts: SubtitleFileFontSource[];
	fonts: SubtitleFileFont[];
	/** The dialogue font of full subtitles is replaced with this font group, per the settings. */
	dialogueFontGroup: string | null;
}

export interface SubtitleFilesJobRequest {
	pairs: { targetPath: string; sourcePath: string }[];
	language: string;
	credit: string;
	/** Folder fonts and uploaded fonts to attach where the subtitles use them. */
	fonts: string[];
}

export interface HdrPlan {
	targetPath: string;
	hdr10Plus: HdrPlusAction;
	/** "dolby-vision": the Dolby Vision original. "file": an AV1 video that carries HDR10+ metadata. */
	sourcePath?: string;
	/** "file": an uploaded HDR10+ JSON file. */
	metadataPath?: string;
	removeDolbyVision: boolean;
	staticMetadata: HdrStaticAction;
	masteringPrimaries?: HdrMasteringPrimaries;
	masteringMaxNits?: number;
	masteringMinNits?: number;
	/** MaxCLL and MaxFALL from the HDR10+ metadata the file ends up with. */
	lightFromHdr10Plus?: boolean;
	maxCll?: number;
	maxFall?: number;
	/** Tag the video as BT.2020 PQ. Only allowed when it has no transfer tag. */
	fixColor: boolean;
	/** Part of a folder batch: files the plan does not fit are skipped instead of failing. */
	batch?: boolean;
	/** Folder batches: leave files that already carry HDR10+ metadata unchanged. */
	skipExisting?: boolean;
}

export interface HdrFinding {
	severity: "error" | "warning";
	code: string;
	message: string;
}

/** What retone found in a video. Only AV1 in MKV with one video track can be changed. */
export interface HdrInspection {
	path: string;
	codec: string;
	editable: boolean;
	/** Why the file cannot be changed. */
	reason?: string;
	formats: string[];
	width: number;
	height: number;
	frames: number | null;
	frameRate: number | null;
	colorPrimaries: number | null;
	transferCharacteristics: number | null;
	matrixCoefficients: number | null;
	colorDescription: string;
	isPq: boolean;
	/** No transfer tag, so the video may be tagged as PQ. */
	untagged: boolean;
	masteringDisplay: { primaries: string; maxNits: number; minNits: number } | null;
	contentLight: { maxCll: number; maxFall: number } | null;
	hdr10PlusFrames: number;
	hdr10PlusScenes: number | null;
	hdr10PlusMaxCll: number | null;
	hdr10PlusMaxFall: number | null;
	dolbyVision: boolean;
	findings: HdrFinding[];
}

/** What a film grain job writes: no grain, grain of a chosen strength, an uploaded table, or the grain the encode lost compared with its original. */
export type GrainAction = "remove" | "synthetic" | "table" | "measure";

/** A change to the film grain synthesis of an AV1 MKV, made without re-encoding and written over the file. */
export interface GrainPlan {
	targetPath: string;
	action: GrainAction;
	/** "synthetic": deviation on the 0 to 255 scale, or the sensor noise at `iso`. */
	strength?: number;
	iso?: number;
	size?: FilmGrainSize;
	chroma?: number;
	/** "table": an uploaded film grain table. */
	tablePath?: string;
	/** "measure": the original with grain that the video was encoded from. */
	sourcePath?: string;
	/** "measure": put back only enough of the measured grain to hide banding. */
	justEnough?: boolean;
	/** "measure": also measure chroma grain. Off by default, since colour detail the encode lost counts as chroma grain. */
	measureChroma?: boolean;
	sampling?: FilmGrainSampling;
	range?: FilmGrainRange;
	/** Keep each table entry's seed on every frame, so the grain pattern stands still. */
	staticGrain?: boolean;
	/** Part of a folder batch: files the plan does not fit are skipped instead of failing. */
	batch?: boolean;
	/** Folder batches: leave files that already have film grain unchanged. */
	skipExisting?: boolean;
}

/** How far a film grain inspection is. `percent` is null while regrain reads the video, which it cannot measure. */
export interface GrainInspectProgress {
	stage: "video" | "table" | "measure";
	percent: number | null;
	detail: string;
}

/** A film grain inspection running on the server, which the Film Grain tool polls. */
export interface GrainInspectRun {
	id: string;
	path: string;
	status: "running" | "done" | "error" | "cancelled";
	startedAt: number;
	progress: GrainInspectProgress;
	result?: GrainInspection;
	error?: string;
}

/** What regrain found in a video. Only AV1 in MKV with one video track can be changed. */
export interface GrainInspection {
	path: string;
	codec: string;
	editable: boolean;
	/** Why the file cannot be changed. */
	reason?: string;
	width: number;
	height: number;
	frames: number | null;
	frameRate: number | null;
	/** Table entries, one for every run of frames with the same grain. 0 means no grain. */
	entries: number;
	/** Average and strongest luma grain deviation on the 0 to 255 scale, null without grain. */
	luma: number | null;
	lumaMax: number | null;
	/** Average chroma grain deviation of Cb and Cr. */
	chroma: number | null;
	findings: HdrFinding[];
}

export type RepairTrackSource = "target" | "source";
export type RepairTrackMode = "copy" | "rabbit";
export type RepairCompression = "preserve" | "none" | "zlib" | "auto";

/** One subtitle track selected for a stream-copy repair/remux job. */
export interface RepairSubtitleTrackPlan {
	source: RepairTrackSource;
	trackId: number;
	mode: RepairTrackMode;
	order: number;
	title: string;
	language: string;
	compression: RepairCompression;
	isDefault: boolean;
	isForced: boolean;
	isEnabled: boolean;
	isHearingImpaired: boolean;
	isOriginal: boolean;
	isCommentary: boolean;
	/** With source "source": which source, 0 for `sourcePath` and 1 on for `extraSources`. */
	sourceIndex?: number;
}

export interface RepairPairSuggestion {
	targetPath: string;
	targetName: string;
	sourcePath: string;
	sourceName: string;
	method: "episode" | "absolute" | "order" | "none";
	/** With method "absolute": the source's number less the target's episode. */
	offset?: number;
}

export interface RepairBatchPairing {
	targetDir: string;
	sourceDir: string;
	pairs: RepairPairSuggestion[];
	unmatchedSources: string[];
}

/** A track of a batch layout plan, pointing at a source subtitle by its position among the subtitles. */
export interface RepairLayoutTrackPlan extends Omit<RepairSubtitleTrackPlan, "source" | "trackId"> {
	position: number;
}

export interface RepairLayoutSourceTrack extends RepairSubtitleTrack {
	position: number;
	releaseGroup: string | null;
}

/** Sources of a batch that share the same subtitle tracks, so one plan fits them all. */
export interface RepairSourceLayout {
	signature: string;
	label: string;
	sourcePaths: string[];
	tracks: RepairLayoutSourceTrack[];
}

export interface RepairPlan {
	targetPath: string;
	sourcePath?: string;
	replaceTarget: boolean;
	replaceFromSource?: boolean;
	/** The source is another release, so its subtitles are retimed to the target by their audio. */
	alignSource?: boolean;
	/** More releases to take tracks from after `sourcePath`, which tracks name by `sourceIndex`. */
	extraSources?: RepairSource[];
	tracks: RepairSubtitleTrackPlan[];
	/** Metadata for the target's own audio tracks. Audio tracks left out keep theirs. */
	audioTracks?: RepairAudioTrackPlan[];
	/** Every audio track ID of the target in the order wanted. Leave out to keep the order. */
	audioOrder?: number[];
	/** Target audio track IDs to leave out of the output. */
	removeAudio?: number[];
	/** Fonts the target's subtitles use but it does not carry. */
	fontFix?: RepairFontFix;
	/**
	 * Rebuild the fonts without changing any track: the font group faces for
	 * the text the file has, and with `subset` every font cut to its characters.
	 */
	fonts?: { rebuild: true; subset: boolean };
	/** Target subtitle track IDs to end at the video's end: later lines are removed and lines running past it are cut. */
	trimSubtitles?: number[];
	/** Target audio track IDs to end at the video's end. Their blocks after it are dropped. */
	trimAudio?: number[];
	/** Target subtitle tracks to move to fit the audio, each by its map. Applied before `trimSubtitles`. */
	retimeSubtitles?: Array<{ trackId: number; map: SubtitleTimeMap }>;
}

export interface RepairFontFix {
	/** Fonts to point the target's ASS tracks at instead, such as a missing "Calligrapher" at the attached "Noto Sans". */
	maps: { from: string; to: string; tracks?: number[] }[];
	/** Text in `from` holding any of `chars` to draw in `to`, all but `keep`, which `from` has and `to` lacks. */
	fallbacks?: { from: string; to: string; chars: string; keep: string; tracks?: number[] }[];
	/** Attachments of the target to remove, by mkvmerge ID, with the file name they had when chosen. */
	remove?: { id: number; fileName: string }[];
	/** Fonts to attach, already named as the subtitles want them. */
	attachments: SubtitleAddFont[];
	/** Folder holding the attachments, removed once the job ends. */
	workDir: string;
}

export interface RepairAudioTrackPlan {
	trackId: number;
	title: string;
	language: string;
	isDefault: boolean;
	isForced: boolean;
	isEnabled: boolean;
	isHearingImpaired: boolean;
	isVisualImpaired: boolean;
	isOriginal: boolean;
	isCommentary: boolean;
}

export interface RepairSource {
	path: string;
	/** Another release, so its subtitles are retimed to the target by their audio. */
	alignSource?: boolean;
}

export interface RepairSubtitleTrack {
	id: number;
	codec: string;
	codecId: string;
	language: string;
	title: string;
	isDefault: boolean;
	isForced: boolean;
	isEnabled: boolean;
	isHearingImpaired: boolean;
	isOriginal: boolean;
	isCommentary: boolean;
	canRabbitProcess: boolean;
	currentCompression: "none" | "zlib";
}

export interface RepairInspectionFile {
	path: string;
	filename: string;
	durationSeconds: number;
	subtitles: RepairSubtitleTrack[];
}

export interface RepairInspection {
	target: RepairInspectionFile;
	source?: RepairInspectionFile;
}

export interface RepairAuditTrack {
	id: number;
	type: "audio" | "subtitles";
	codec: string;
	language: string;
	title: string;
	isDefault: boolean;
	isForced: boolean;
	isEnabled: boolean;
	isHearingImpaired: boolean;
	isVisualImpaired: boolean;
	isTextDescriptions: boolean;
	isOriginal: boolean;
	isCommentary: boolean;
	compression: "none" | "zlib";
	/** Seconds the track lasts longer than the video, when that is more than a moment. */
	overrunSeconds?: number;
}

export interface RepairAuditFile {
	path: string;
	/** Original input for this encoded file when the audit came from completed jobs. */
	sourcePath?: string;
	filename: string;
	group: number;
	groupLabel: string;
	differences: string[];
	tracks: RepairAuditTrack[];
	/** The subtitles are not in the order an encode would give them by the default settings. */
	subtitlesOutOfOrder?: boolean;
}

export interface RepairAuditGroup {
	group: number;
	label: string;
	count: number;
	representativePath: string;
}

/** A subtitle language of a folder audit and the files it is missing from. */
export interface RepairAuditLanguage {
	language: string;
	fileCount: number;
	trackCount: number;
	missingFrom: string[];
}

export interface RepairFolderAudit {
	path?: string;
	files: RepairAuditFile[];
	groups: RepairAuditGroup[];
	languages: RepairAuditLanguage[];
}

export interface RepairAuditLanguageRemoval {
	paths: string[];
	languages: string[];
	replaceTarget: boolean;
}

export interface RepairAuditSubtitleOrder {
	paths: string[];
	replaceTarget: boolean;
}

/** Which tracks longer than the video to end with it. */
export interface RepairAuditTrim extends RepairAuditSubtitleOrder {
	subtitles: boolean;
	audio: boolean;
}

/** How a subtitle track's lines move: scaled for a frame rate change, then shifted by the piece their start falls in. */
export interface SubtitleTimeMap {
	scale: number;
	pieces: Array<{ fromMs: number; offsetMs: number }>;
}

/**
 * - `synced`: the dialogue follows the speech in the audio.
 * - `off`: it does not, and moving it by `map` makes it follow the speech.
 * - `unsure`: it may be off, but the audio does not back a change.
 * - `unchecked`: it could not be measured, such as a signs track without a dialogue track to follow.
 */
export type SubtitleTimingStatus = "synced" | "off" | "unsure" | "unchecked";

export interface RepairAuditTimingTrack {
	id: number;
	language: string;
	title: string;
	status: SubtitleTimingStatus;
	/** How to move the track to fit the audio, when it is off or unsure. */
	map?: SubtitleTimeMap;
	/** How well the dialogue fits the speech, 0 to 1, as it is and after moving it. */
	fitBefore?: number;
	fitAfter?: number;
	/** A signs, songs or forced track moves with this dialogue track of the same language. */
	follows?: number;
	/** The track the others were measured against, taken as correct. */
	isReference?: boolean;
	note?: string;
}

export interface RepairAuditTimingFile {
	path: string;
	/** Text subtitle tracks. Picture tracks are not measured. */
	tracks: RepairAuditTimingTrack[];
	/** Why the audio was used when a reference track was asked for. */
	referenceNote?: string;
	error?: string;
}

/**
 * What dialogue is measured against: the speech in the audio, or the first
 * dialogue track of each file, of `language` when given, taken as correct.
 */
export type SubtitleTimingReference = { kind: "audio" } | { kind: "track"; language?: string };

export interface RepairAuditSubtitleSync {
	files: Array<{ path: string; tracks: Array<{ trackId: number; map: SubtitleTimeMap }> }>;
	replaceTarget: boolean;
}

export type RepairAuditSubtitleMetadata = Pick<
	RepairSubtitleTrackPlan,
	"title" | "language" | "isDefault" | "isForced" | "isEnabled" | "isHearingImpaired" | "isOriginal" | "isCommentary"
>;

export type RepairAuditAudioMetadata = Omit<RepairAudioTrackPlan, "trackId">;

export interface RepairAuditGroupEdit {
	paths: string[];
	expectedTracks: RepairAuditTrack[];
	subtitles: RepairAuditSubtitleMetadata[];
	/** Every audio track in order. Leave out to keep the audio as it is. */
	audio?: RepairAuditAudioMetadata[];
	/** The positions of the audio tracks in the order wanted, such as [1, 0]. Leave out to keep the order. */
	audioOrder?: number[];
	/** The positions of the subtitle tracks in the order wanted. Leave out to keep the order. */
	subtitleOrder?: number[];
	/** The positions of the subtitle tracks to remove from every file of the group. */
	removeSubtitles?: number[];
	/** The positions of the audio tracks to remove from every file of the group. */
	removeAudio?: number[];
	replaceTarget: boolean;
}

/** A Rabbit Boost scene, in frames of the final encode. */
export interface TelemetryZone {
	start: number;
	end: number;
	crf: number;
	/** The scene's 15th percentile SSIMULACRA2 score in the fast pass. */
	score: number;
	fastKbps: number;
	/** Bitrate the final pass is expected to give the scene. */
	predictedKbps: number;
	/** The CRF was raised to keep the scene under the bitrate cap. */
	capped: boolean;
}

/** Bytes and frames written in each second of an encode pass, read from its growing IVF file. */
export interface TelemetryPass {
	bytes: number[];
	frames: number[];
	/** Frames written so far. */
	done: number;
	total: number;
}

/** What an encode measured on its way, for the live view. Bitrate and zones come from Rabbit Boost only. */
export interface JobTelemetry {
	jobId: string;
	/** Raised on every change, so an unchanged view is not sent again. */
	version: number;
	fps: number;
	/** Highest bitrate in kb/s, 0 for none. */
	maxKbps: number;
	rabbitBoost: boolean;
	baseCrf?: number;
	/** The final pass's bitrate as a share of the fast pass's at the base CRF, for a rough size during the fast pass. */
	fastShare?: number;
	fast?: TelemetryPass;
	final?: TelemetryPass;
	zones?: TelemetryZone[];
}

export interface JobLiveView {
	filename: string;
	status: JobStatus;
	progress: number;
	currentStage: string;
	steps: JobStep[];
	startedAt?: number;
	finishedAt?: number;
	estimatedFinalSize?: string;
	encodedFileSize?: string;
	error?: string;
	/** Null when the job has none, or when it has not changed since the version asked with. */
	telemetry: JobTelemetry | null;
	telemetryVersion: number;
}

export interface Job {
	kind?: JobKind;
	id: string;
	filename: string;
	inputPath: string;
	/** Aligned grainy original for an externally denoised input. */
	originalSourcePath?: string;
	/** Generate a measured FGS table as a step of the encode for this mapped input. */
	autoFilmGrain?: boolean;
	relativePath: string;
	status: JobStatus;
	progress: number;
	queueOrder: number;
	currentStage: string;
	steps: JobStep[];
	settings: JobSettings;
	probe?: ProbeResult;
	outputFilename?: string;
	error?: string;
	/** A finished job that left something out, such as languages it could not translate. */
	warning?: string;
	startedAt?: number;
	finishedAt?: number;
	estimatedVideoSize?: string;
	estimatedFinalSize?: string;
	encodedVideoSize?: string;
	encodedFileSize?: string;
	replaceSource: boolean;
	repairPlan?: RepairPlan;
	hdrPlan?: HdrPlan;
	grainPlan?: GrainPlan;
	subtitleAddPlan?: SubtitleAddPlan;
	audioPlan?: ReleaseAudioPlan;
	audioTracksPlan?: AudioTracksPlan;
	discPlan?: DiscPlan;
	/** The name the output keeps before its tags, instead of one read from the input's file name. */
	outputTitle?: string;
	/** A library folder the result goes into in place of the output folder. */
	outputRoot?: string;
	/** Where the input came from, such as BDMV for a disc remux, written as the SOURCE tag when the input has none. */
	sourceLabel?: string;
	/** The disc range a disc remux came from, written into the tags so the original can be found again on another system. */
	discOrigin?: DiscOrigin;
	autoDenoisePlan?: AutoDenoiseAppliedRange[] | null;
	/** The crop the encode applied, in pixels of the source, so the source can be measured against the encode. */
	cropRect?: PreviewCrop;
}

export interface LanguageDetector {
	version: string | null;
}

export interface AppConfig {
	inputDir: string;
	outputDir: string;
	tempDir: string;
	fontsStockDir: string;
	fontsUserDir: string;
	port: number;
	defaults: JobSettings;
	organization: string;
	libraryDirs: string[];
	recycleBinDir: string;
	systemFontDirs: string[];
	languageDetector: LanguageDetector;
	regrain: { version: string | null };
	retone: { version: string | null };
	/** Naming formats for disc imports. */
	naming: NamingFormats;
}

export interface SubtitlePreviewTrack {
	index: number;
	codec: string;
	language: string;
	/** Country flag emoji derived from language */
	flag: string;
	title: string;
	trackName: string;
	trackType: string;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired: boolean;
	isCommentary: boolean;
	isOriginal: boolean;
	isText: boolean;
	isTranslated: boolean;
}

export interface SubtitlePreviewResult {
	source: SubtitlePreviewTrack[];
	output: SubtitlePreviewTrack[];
}

/**
 * ASS V4+ "Default" style written when converting SRT->ASS, and the font used
 * when restyling existing ASS dialogue. Pixel values are in PlayResY=1080
 * space; libass rescales them to the real frame, so they hold "at 1080p"
 * regardless of the encoded resolution.
 */
export interface SubtitleStyle {
	/** Font family / face name (also the attachment injected into the MKV). */
	fontName: string;
	/** Font size in 1080p px. */
	fontSize: number;
	/** Primary fill colour, ASS &HAABBGGRR (AA: 00=opaque, FF=transparent). */
	primaryColour: string;
	/** Outline / border colour. */
	outlineColour: string;
	/** Shadow (back) colour - alpha controls how light the shadow reads. */
	backColour: string;
	/** Outline thickness in 1080p px. */
	outline: number;
	/** Shadow depth in 1080p px. */
	shadow: number;
	/**
	 * ASS numpad alignment (2 = bottom-centre). When restyling existing ASS only
	 * the horizontal column is applied (each style keeps its own top/bottom row).
	 */
	alignment: number;
	/** Vertical (bottom) margin in 1080p px. */
	marginV: number;
	/** Left margin in 1080p px. */
	marginL: number;
	/** Right margin in 1080p px. */
	marginR: number;
	/** Bold flag. Off by default - weight comes from the face name (e.g. SemiBold). */
	bold: boolean;
	fontAxes: Record<string, number>;
}

export interface AudioPreviewTrack {
	index: number;
	codec: string;
	language: string;
	flag: string;
	title: string;
	trackType: AudioTrackType; // "main" | "commentary" | "descriptive"
	channels: number;
	channelLayout: string;
	bitrate?: number; // source: input bitrate from probe (raw)
	outputBitrate?: number; // output: predicted Opus bitrate in kbps
	isDefault: boolean;
	isOriginal: boolean;
}

export interface AudioPreviewResult {
	source: AudioPreviewTrack[];
	output: AudioPreviewTrack[];
}

export interface BitrateSamplePoint {
	t: number;
	kbps: number;
}

export interface NoiseSamplePoint {
	t: number;
	y: number;
}

export interface NoiseScenePoint {
	start: number;
	end: number;
	/** Classifier value for the scene: peak bitplane-noise reading, bitrate ratio vs. file median, or grain deviation (see AutoDenoiseMetric). */
	value: number;
}

export interface BitrateNoiseData {
	samples: NoiseSamplePoint[];
	scenes: NoiseScenePoint[];
	cuts: number[];
}

/**
 * Response for GET /api/jobs/:id/bitrate-analysis.
 *   - "source"  : job's source file still exists. Includes noise samples for
 *                 auto-denoise threshold calibration.
 *   - "encoded" : job is done and its source was cleaned up; only the final
 *                 output's bitrate is available.
 */
export type EncodeMetric = "ssimulacra2" | "xpsnr" | "vmaf";

export interface EncodeMetricSummary {
	mean: number;
	/** 5th percentile, the score the worst 5% of frames fall below. */
	p5: number;
	min: number;
	/** Source frame of the worst score. */
	minFrame: number;
	count: number;
}

/** A finished encode scored against its source over the whole video. */
export interface EncodeMeasurement {
	status: "running" | "done" | "error" | "cancelled";
	progress: number;
	detail?: string;
	error?: string;
	/** "frame", or seconds between samples. */
	interval: "frame" | number;
	metrics: EncodeMetric[];
	withGrain: boolean;
	/** Source frames between samples, and the source frame of the first one. */
	step: number;
	firstFrame: number;
	fps: number;
	values: Partial<Record<EncodeMetric, Array<number | null>>>;
	summary: Partial<Record<EncodeMetric, EncodeMetricSummary>>;
	startedAt: number;
	finishedAt?: number;
}

export interface BitrateAnalysisResult {
	/** "file" is any video chosen in the Bitrate Analysis tool, without a job. */
	mode: "source" | "encoded" | "file";
	durationSec: number;
	bitrate: BitrateSamplePoint[];
	noise: BitrateNoiseData | null;
	/** Which classifier metric `noise`/`thresholds` reflect (mode "source" only). */
	metric?: AutoDenoiseMetric;
	thresholds?: AutoDenoiseThresholds;
	appliedPlan?: AutoDenoiseAppliedRange[] | null;
	/** Scene CRFs and the encode's passes, for a finished Rabbit Boost encode. */
	telemetry?: JobTelemetry | null;
	/** Scores against the source, once measured. */
	measurement?: EncodeMeasurement | null;
	/** The source is still there, so the encode can be measured against it. */
	canMeasure?: boolean;
	/** Set while the scenes of the source are still being measured. `noise` then holds the scenes measured so far. */
	progress?: { fraction: number; detail: string } | null;
}

export interface PreviewSampleVsFrame {
	/** Zero-based index in the active VS chain. */
	index: number;
	/** Namespaced preset id (e.g. "stock:f3k_deband"). */
	presetId: string;
	/** Bare preset id, useful for filenames or download labels. */
	bareId: string;
	/** Human-readable label like "F3K Deband (heavy)". */
	label: string;
}

export interface PreviewSamplePrepareFrame {
	/** Which prepare-filter step this snapshot came from. */
	kind: "crop" | "downscale" | "deband" | "denoise";
	/** Human-readable label like "Debanding (medium)" or "Auto denoise (GPU/Vulkan)". */
	label: string;
}

/** Extra comparison video picked by the user (e.g. the original source of an already denoised input). */
export interface PreviewReference {
	index: number;
	path: string;
	/** File name, shown next to the label. */
	name: string;
	/** Short user-facing label like "Original". */
	label: string;
	/** Set when the file is unlikely to line up frame for frame with the job source. */
	warning?: string;
}

export interface PreviewSample {
	index: number;
	timestampSec: number;
	windowSeconds: number;
	encodedSizeBytes: number;
	encodedSizeHuman: string;
	projectedTotalBytes: number;
	projectedTotalHuman: string;
	encodedBitrateKbps: number;
	vsFrames: PreviewSampleVsFrame[];
	prepareFrames: PreviewSamplePrepareFrame[];
	/** Indices into PreviewState.references whose still was captured for this sample. */
	refFrames: number[];
	crop?: PreviewCrop;
	/** Encode scored against the source clip, by metric. */
	scores?: Partial<Record<PreviewMetricName, PreviewMetricSummary>>;
	/** Score of every frame of the clip, by metric. */
	scoreValues?: Partial<Record<PreviewMetricName, Array<number | null>>>;
	scoreError?: string;
}

export interface PreviewState {
	jobId: string;
	status: "idle" | "running" | "done" | "error" | "cancelled";
	progress: number;
	currentDetail: string;
	samples: PreviewSample[];
	references: PreviewReference[];
	/** Metrics the samples were scored with, and whether the encode was decoded with its film grain. */
	metrics?: PreviewMetricName[];
	metricsWithGrain?: boolean;
	/** How the stills were made. Previews from before the choice existed have none. */
	stillStyle?: StillStyle;
	/** Frame rate of the source, to place each scored frame in time. */
	fps?: number;
	error?: string;
	startedAt?: number;
	finishedAt?: number;
	settingsFingerprint: string;
	sampleCount: number;
	windowSeconds: number;
}

export type VsParamType = "float" | "int" | "bool" | "enum";
export type VsParamValue = number | boolean | string;
export type VsPresetSource = "stock" | "user";

export interface VsParamSpec {
	key: string;
	label: string;
	type: VsParamType;
	min?: number;
	max?: number;
	step?: number;
	enum?: string[];
	help?: string;
	/** Per-level default values. Keys must match the preset's `levels` array. */
	defaults: Record<string, VsParamValue>;
}

export interface VsPresetManifest {
	/** Namespaced id: "stock:finedehalo" or "user:my_dehalo". */
	id: string;
	/** Bare id from the manifest file (without source prefix). */
	bareId: string;
	name: string;
	description: string;
	category?: string;
	supports: { bitDepth: number[]; hdr: boolean };
	/** Ordered list of level names this preset offers (e.g. ["light","medium","heavy"]). */
	levels: string[];
	params: VsParamSpec[];
	source: VsPresetSource;
	/** Absolute path to the .vpy script. */
	scriptPath: string;
	/** Absolute path to the .json manifest. */
	manifestPath: string;
}

/**
 * One entry in a job's VapourSynth filter chain.
 *
 *   presetId : namespaced id of the preset to run.
 *   level    : "off" disables this entry without removing it; otherwise must
 *              be one of the preset's declared levels.
 *   params   : per-level override map. Pre-populated from manifest defaults
 *              when the entry is created; users can edit individual values
 *              in Advanced settings without losing other levels' tweaks.
 *              Shape: { [level]: { [paramKey]: value } }
 */
export interface VsFilterEntry {
	presetId: string;
	level: string;
	params: Record<string, Record<string, VsParamValue>>;
}

/** A video of a font check. */
export interface FontCheckFile {
	path: string;
	fileName: string;
	/** Families of the fonts attached to it. */
	families: string[];
	/** Normalized names of the fonts its ASS tracks use and it does not carry. */
	missing: string[];
	/** Its tracks, for the repair plan that fixes it. */
	tracks: RepairAuditTrack[];
	/** Fonts it carries that lack characters its subtitles draw in them. */
	gaps?: FontCheckFileGap[];
	/** Font families it carries that no subtitle line draws text in, with their attachments. */
	unused?: FontCheckFileUnused[];
	/** Every font family it carries, with the text its subtitles draw in it. */
	fonts?: FontCheckFileFont[];
	/** Why its subtitles could not be read. */
	error?: string;
}

export interface FontCheckFileUnused {
	/** Normalized family. */
	key: string;
	family: string;
	attachments: { id: number; fileName: string }[];
	/** Bytes the attachments take. */
	size: number;
}

/** A font family one video carries, and the text its subtitles draw in it. */
export interface FontCheckFileFont {
	/** Normalized family. */
	key: string;
	family: string;
	attachments: { id: number; fileName: string }[];
	/** Bytes the attachments take. */
	size: number;
	/** A face Rabbit made from the font group. */
	rabbit?: true;
	/** The names the subtitles call it by, as they write them. */
	names: string[];
	/**
	 * Subtitle tracks that draw text in it, with how many lines each, some of
	 * the text, and the families that draw all of it: ones the video carries,
	 * and library ones it does not.
	 */
	tracks: { id: number; lines: number; samples: string[]; fits: { family: string; library?: true }[] }[];
	/** Characters drawn in it. */
	chars: string;
}

/** A font family the videos carry, with the subtitles that draw text in it. */
export interface FontCheckFont {
	key: string;
	family: string;
	/** Videos that carry it. */
	files: number;
	/** Bytes it takes in all of them. */
	size: number;
	rabbit?: true;
	/** Lines drawn in it, by the language of their tracks, each with the families to draw them in instead. */
	languages: FontCheckFontLanguage[];
	lines: number;
	/** Text drawn in it, to preview it with. */
	samples: string[];
	/** Id of a copy to preview it with. */
	preview?: string;
}

/** The lines of one language drawn in a font the videos carry. */
export interface FontCheckFontLanguage {
	language: string;
	/** Videos with such lines. */
	files: number;
	lines: number;
	samples: string[];
	/** Families to draw these lines in instead, each with every character they draw, with the videos each fits, the one fitting most first. */
	replacements: { family: string; files: number; library?: { size: number }; preview?: string }[];
	/** Characters these lines draw that the font lacks. */
	problem?: FontCheckProblem;
}

/** Characters the lines of one language draw in a font that lacks them, and the ways to draw them. */
export interface FontCheckProblem {
	missing: string;
	lines: number;
	files: number;
	/** Lines with the missing characters. */
	samples: string[];
	/** The gaps behind it, by key. */
	gaps: string[];
	/** Videos where Rabbit gives the font the characters it cut out back. */
	restorable?: number;
	/** Families to draw only the text with missing characters in, the rest staying in the font. */
	fallbacks: FontCheckFallback[];
	/** The fix to pick when nobody chooses. */
	suggestion?: FontCheckChoice;
}

/** A fix for the lines of one language in one font. */
export type FontCheckChoice = { kind: "restore" } | { kind: "replace"; family: string } | { kind: "fallback"; family: string };

/** A font family some videos carry that none of their subtitle lines draw text in. */
export interface FontCheckUnused {
	key: string;
	family: string;
	/** Videos that carry it unused. */
	files: number;
	/** Bytes it takes in all of them. */
	size: number;
}

/** Text of one video drawn in a font it carries that cannot draw all of it. */
export interface FontCheckFileGap {
	/** The folder's gap it belongs to. */
	key: string;
	/** Subtitle tracks with the text. */
	tracks: number[];
	lines: number;
	/** Lines with the text in each track of `tracks`, in the same order. */
	trackLines?: number[];
	/** Characters the font lacks. */
	missing: string;
	/** Characters of that text the font does draw, which a fallback without them leaves in it. */
	has: string;
	/**
	 * Families that draw every missing character: ones the video carries, and
	 * library ones it does not. Each with the characters of `has` it lacks,
	 * which stay in the old font, and what its lines would still leave undrawn.
	 */
	fits: { family: string; keep: string; left?: string; library?: true }[];
	/** The font lacks them only because Rabbit cut them out, and its full copy is stored. */
	restorable?: boolean;
}

/** A font the videos carry that cannot draw text their subtitles draw in it. */
export interface FontCheckGap {
	/** The normalized font and the script, joined by a line break. */
	key: string;
	/** As the subtitles write it. */
	font: string;
	/** The writing system of the missing characters, such as "Thai". */
	script: string;
	missing: string;
	/** Videos with such text. */
	files: number;
	lines: number;
	/** Languages of the tracks with such text. */
	languages: string[];
	samples: string[];
	/** Videos where the font gets them back from its full copy. */
	restorable?: number;
	/** Fonts to draw that text in instead, the suggested one first. */
	fallbacks: FontCheckFallback[];
}

export interface FontCheckFallback {
	family: string;
	/** Videos it fits. */
	files: number;
	/** Characters that stay in the old font, as this one lacks them. */
	keep?: string;
	/** Characters its lines would still leave undrawn, in some video. */
	left?: string;
	/** From the font library, attached whole to videos that lack it. */
	library?: { size: number };
	/** Id of a copy to preview it with. */
	preview?: string;
}

/** A font the subtitles of a folder use that some of its videos do not carry. */
export interface FontCheckMissing {
	key: string;
	/** As the subtitles write it. */
	name: string;
	/** Videos missing it. */
	files: number;
	windows?: boolean;
	/** The carried family most like it, by name. */
	closest?: string;
}

export interface FontCheckResult {
	folder: string;
	files: FontCheckFile[];
	missing: FontCheckMissing[];
	gaps?: FontCheckGap[];
	unused?: FontCheckUnused[];
	fonts?: FontCheckFont[];
	/** Fonts attached to the videos, which missing fonts can be pointed at, with how many videos carry each. */
	families: { family: string; files: number }[];
}

export interface FontCheckProgress {
	id: string;
	done: number;
	total: number;
	current: string;
	result?: FontCheckResult;
	error?: string;
}

export interface FontCheckJobRequest {
	scanId: string;
	/** Missing fonts to attach uploaded fonts for, by key. */
	uploads: { key: string; path: string }[];
	/** Missing fonts to point at a family a video carries, an uploaded font or a library font, by key. */
	maps: { key: string; to: string }[];
	/** Missing fonts to attach a library font for that already has their name, by key. */
	library?: { key: string; family: string }[];
	/** Text a carried font cannot draw, to draw in another font, or "__restore__" to give the font its characters back, by gap key. With a language, only its tracks. */
	fallbacks?: { key: string; to: string; language?: string }[];
	/** Families no subtitle line uses to remove, by key. */
	remove?: string[];
	/** Lines of one language to draw in another family instead, by font key. A family left with no lines is removed. */
	replace?: { key: string; language: string; to: string }[];
	replaceTarget: boolean;
}
