import { existsSync, mkdirSync, rmSync } from "fs";
import { randomUUID } from "crypto";
import { dirname, extname, join } from "path";
import type { Web } from "@rabbit-company/web";
import type { AppConfig, FontCheckJobRequest, FontCheckProgress, SubtitleFileFontSource } from "../core/types";
import { Logger } from "../core/logger";
import { CancelledError } from "../core/process";
import { buildFontCheckPlans, checkFolderFonts, RESTORE, type FontCheckUpload, type FontPreviews } from "../pipeline/font-check";
import { fontRegistry } from "../fonts/fonts";
import { readFontSource } from "../pipeline/subtitle-files";
import { normalizeFontName } from "../subtitles/ass-classifier";
import { addRepairJob, getAllJobs } from "../queue/store";
import { mkvFiles } from "./hdr";
import { resolveAllowedDirectory, resolveAllowedMkv } from "./repair";
import { resolveFont } from "./subtitle-files";

const TTL_MS = 6 * 3_600_000;
const MAX_SCANS = 10;

interface Scan extends FontCheckProgress {
	controller: AbortController;
	startedAt: number;
	previews: FontPreviews;
}

const scans = new Map<string, Scan>();

function drop(scan: Scan): void {
	scan.controller.abort();
	scans.delete(scan.id);
	rmSync(scan.previews.dir, { recursive: true, force: true });
}

function prune(): void {
	const now = Date.now();
	for (const scan of [...scans.values()]) if (now - scan.startedAt > TTL_MS) drop(scan);
	while (scans.size >= MAX_SCANS) drop([...scans.values()].sort((a, b) => a.startedAt - b.startedAt)[0]!);
}

const FONT_TYPES: Record<string, string> = { ".otf": "font/otf", ".otc": "font/collection", ".ttc": "font/collection" };

const MAX_VIDEOS = 2000;

/** The folder all paths share, so a check of single videos is still labelled by where they are. */
function commonFolder(paths: string[]): string {
	let folder = dirname(paths[0]!);
	while (!paths.every((path) => path.startsWith(`${folder}/`)) && folder !== dirname(folder)) folder = dirname(folder);
	return folder;
}

const view = ({ controller, startedAt, previews, ...progress }: Scan): FontCheckProgress => progress;

export function registerFontCheckRoutes(app: Web, config: AppConfig): void {
	/** Starts reading the subtitles of every MKV in a folder, or of chosen videos, for fonts they use but do not carry. */
	app.post("/api/font-check/scan", async (c) => {
		try {
			const raw = (await c.req.json()) as { folder?: unknown; targets?: unknown; recursive?: unknown };
			let folder: string;
			let paths: string[];
			if (Array.isArray(raw.targets)) {
				if (!raw.targets.length || raw.targets.length > MAX_VIDEOS) throw new Error(`Choose from 1 to ${MAX_VIDEOS} videos`);
				paths = [...new Set(raw.targets.map((path) => resolveAllowedMkv(path, config, "Video")))];
				folder = commonFolder(paths);
			} else {
				folder = resolveAllowedDirectory(raw.folder, config);
				paths = mkvFiles(folder, raw.recursive === true);
				if (!paths.length) throw new Error("The folder has no MKV files");
			}
			prune();
			const id = randomUUID();
			const previews: FontPreviews = { dir: join(config.tempDir, "font-check-previews", id), files: new Map() };
			mkdirSync(previews.dir, { recursive: true });
			const scan: Scan = { id, done: 0, total: paths.length, current: "", controller: new AbortController(), startedAt: Date.now(), previews };
			scans.set(id, scan);
			const tempDir = join(config.tempDir, `font-check-${id}`);
			mkdirSync(tempDir, { recursive: true });
			void checkFolderFonts(
				folder,
				paths,
				tempDir,
				(done, current) => Object.assign(scan, { done, current }),
				scan.controller.signal,
				config.defaults.fontGroup,
				previews,
			)
				.then((result) => (scan.result = result))
				.catch((error) => {
					scan.error = error instanceof CancelledError ? "The font check was cancelled" : error instanceof Error ? error.message : String(error);
					if (!(error instanceof CancelledError)) Logger.error(`[fonts] Font check of ${folder} failed: ${scan.error}`);
				})
				.finally(() => rmSync(tempDir, { recursive: true, force: true }));
			return c.json(view(scan), 201);
		} catch (error: any) {
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});

	app.get("/api/font-check/scan/:id", (c) => {
		const scan = scans.get(c.params.id!);
		if (!scan) return c.json({ error: "The font check has expired. Check the fonts again." }, 404);
		return c.json(view(scan));
	});

	app.delete("/api/font-check/scan/:id", (c) => {
		const scan = scans.get(c.params.id!);
		if (scan) drop(scan);
		return c.json({ ok: true });
	});

	/** A font of the check, to draw text in it: a copy of one the videos carry, or a face of the font library. */
	app.get("/api/font-check/scan/:id/font/:preview", (c) => {
		const path = scans.get(c.params.id!)?.previews.files.get(c.params.preview!);
		if (!path || !existsSync(path)) return c.json({ error: "Font not found" }, 404);
		return new Response(Bun.file(path), {
			headers: { "Content-Type": FONT_TYPES[extname(path).toLowerCase()] ?? "font/ttf", "Cache-Control": "private, max-age=3600" },
		});
	});

	/** One repair per video a fix reaches: uploaded fonts attached, mapped fonts pointed at fonts the video carries. */
	app.post("/api/font-check/jobs", async (c) => {
		let workRoot = "";
		try {
			const raw = (await c.req.json()) as Partial<FontCheckJobRequest>;
			const result = typeof raw.scanId === "string" ? scans.get(raw.scanId)?.result : undefined;
			if (!result) throw new Error("The font check has expired. Check the fonts again.");
			const requested = raw.library ?? [];
			const rawFallbacks = raw.fallbacks ?? [];
			if (
				!Array.isArray(raw.uploads) ||
				!Array.isArray(raw.maps) ||
				!Array.isArray(requested) ||
				!Array.isArray(rawFallbacks) ||
				raw.uploads.length + raw.maps.length + requested.length + rawFallbacks.length > 300
			)
				throw new Error("Invalid font fixes");
			const keys = new Set(result.missing.map((m) => m.key));
			const uploads: FontCheckUpload[] = [];
			for (const upload of raw.uploads) {
				if (!keys.has(upload?.key)) throw new Error("A fix names a font the check did not find missing");
				const font = await readFontSource(resolveFont(upload.path, config), c.req.signal);
				if (!font) throw new Error("An uploaded font could not be read, upload it again");
				uploads.push({ ...font, key: upload.key });
			}
			const maps = raw.maps.map((map) => {
				const to = typeof map?.to === "string" ? map.to.trim() : "";
				if (!keys.has(map?.key) || !to || /[,\\{}]/.test(to)) throw new Error("Invalid font mapping");
				if (normalizeFontName(to) === map.key) throw new Error("A font cannot be mapped to itself");
				return { key: map.key, to };
			});
			const faces = fontRegistry.list().flatMap((group) => group.faces);
			const libraryFamily = (family: string) => faces.filter((face) => normalizeFontName(face.family) === normalizeFontName(family));
			const library = requested.map((entry) => {
				const family = typeof entry?.family === "string" ? entry.family : "";
				if (!keys.has(entry?.key) || !family) throw new Error("Invalid library font");
				if (!libraryFamily(family).some((face) => face.names.includes(entry.key))) throw new Error(`The library has no font named "${entry.key}" in ${family}`);
				return { key: entry.key, family };
			});
			const gaps = new Map((result.gaps ?? []).map((g) => [g.key, g]));
			const fallbacks = rawFallbacks.map((entry) => {
				const gap = typeof entry?.key === "string" ? gaps.get(entry.key) : undefined;
				const to = typeof entry?.to === "string" ? entry.to.trim() : "";
				const known = to === RESTORE ? !!gap?.restorable : !!gap?.fallbacks.some((f) => normalizeFontName(f.family) === normalizeFontName(to));
				if (!gap || !known) throw new Error("Invalid font fallback");
				if (entry.language === undefined) return { key: gap.key, to };
				if (typeof entry.language !== "string" || !gap.languages.includes(entry.language)) throw new Error("Invalid font fallback");
				return { key: gap.key, to, language: entry.language };
			});
			if (new Set(fallbacks.map((f) => `${f.key}\n${f.language ?? ""}`)).size < fallbacks.length) throw new Error("Invalid font fallback");
			if (raw.remove !== undefined && (!Array.isArray(raw.remove) || raw.remove.length > 300)) throw new Error("Invalid fonts to remove");
			const unusedKeys = new Set((result.unused ?? []).map((u) => u.key));
			const remove = (raw.remove ?? []).map((key) => {
				if (typeof key !== "string" || !unusedKeys.has(key)) throw new Error("A font to remove is not one the check found unused");
				return key;
			});
			if (raw.replace !== undefined && (!Array.isArray(raw.replace) || raw.replace.length > 300)) throw new Error("Invalid fonts to replace");
			const fonts = new Map((result.fonts ?? []).map((font) => [font.key, font]));
			const replace = (raw.replace ?? []).map((entry) => {
				const font = typeof entry?.key === "string" ? fonts.get(entry.key) : undefined;
				const to = typeof entry?.to === "string" ? entry.to.trim() : "";
				const language = font?.languages.find((l) => l.language === entry?.language);
				if (!font || font.rabbit || !language?.replacements.some((r) => normalizeFontName(r.family) === normalizeFontName(to)))
					throw new Error("Invalid font replacement");
				return { key: font.key, language: language.language, to };
			});
			if (new Set(replace.map((r) => `${r.key}\n${r.language}`)).size < replace.length) throw new Error("Invalid font replacement");
			if (!uploads.length && !maps.length && !library.length && !fallbacks.length && !remove.length && !replace.length)
				throw new Error("Choose a fix for at least one font");
			const wanted = new Set(
				[
					...library.map((l) => l.family),
					...maps.map((m) => m.to),
					...fallbacks.filter((f) => f.to !== RESTORE).map((f) => f.to),
					...replace.map((r) => r.to),
				].map(normalizeFontName),
			);
			const libraryFonts: SubtitleFileFontSource[] = faces
				.filter((face) => wanted.has(normalizeFontName(face.family)))
				.map(({ path, fileName, family, names }) => ({ path, fileName, family, names }));

			workRoot = join(config.tempDir, "font-fix", randomUUID());
			const { plans, unreachable } = buildFontCheckPlans(
				result,
				{ maps, library, fallbacks, remove, replace, replaceTarget: raw.replaceTarget !== false },
				uploads,
				workRoot,
				libraryFonts,
			);
			if (!plans.length) throw new Error("None of the videos can be fixed with these choices");
			const busy = new Set(
				getAllJobs()
					.filter((job) => !["done", "error", "cancelled"].includes(job.status))
					.flatMap((job) => [job.inputPath, job.repairPlan?.targetPath]),
			);
			const queued = plans.find((plan) => busy.has(plan.targetPath));
			if (queued) throw new Error(`${queued.targetPath.split("/").at(-1)} already has a job waiting. Let it finish first.`);
			const jobIds = plans.map((plan) => addRepairJob(plan).id);
			return c.json({ jobIds, unreachable }, 201);
		} catch (error: any) {
			if (workRoot) rmSync(workRoot, { recursive: true, force: true });
			return c.json({ error: error?.message || String(error) }, 400);
		}
	});
}
