import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { CancelledError, run } from "../core/process";

export interface DvdImage {
	startMs: number;
	endMs: number;
	hash: string;
	png: Uint8Array;
}

/** FFmpeg renders each DVD subtitle when it appears; FFprobe supplies its duration. */
export async function readDvdImages(path: string, streamIndex: number, tempDir: string, signal?: AbortSignal): Promise<DvdImage[]> {
	const dir = join(tempDir, `dvd_${streamIndex}`);
	mkdirSync(dir, { recursive: true });
	const packets = await run(
		[
			"ffprobe",
			"-v",
			"error",
			"-select_streams",
			String(streamIndex),
			"-show_packets",
			"-show_entries",
			"packet=stream_index,pts_time,duration_time",
			"-of",
			"json",
			path,
		],
		{ signal },
	);
	if (signal?.aborted) throw new CancelledError();
	if (packets.code !== 0) throw new Error(`Could not read DVD subtitle timing: ${packets.stderr.slice(-300)}`);
	const cues = ((JSON.parse(packets.stdout).packets ?? []) as Array<{ stream_index: number; pts_time?: string; duration_time?: string }>)
		.filter((packet) => packet.stream_index === streamIndex && Number.isFinite(Number(packet.pts_time)))
		.map((packet) => ({
			pts: Math.round(Number(packet.pts_time) * 1_000_000),
			startMs: Math.round(Number(packet.pts_time) * 1000),
			durationMs: Math.round(Number(packet.duration_time) * 1000),
		}));
	if (!cues.length) return [];
	const pattern = join(dir, "cue_%d.png");
	const rendered = await run(
		[
			"ffmpeg",
			"-v",
			"error",
			"-y",
			"-i",
			path,
			"-filter_complex",
			`[0:${streamIndex}]format=yuv420p,signalstats,metadata=print:file=frames.txt[out]`,
			"-map",
			"[out]",
			"-fps_mode",
			"passthrough",
			"-enc_time_base",
			"1:1000000",
			"-frame_pts",
			"1",
			pattern,
		],
		{ cwd: dir, signal },
	);
	if (signal?.aborted) throw new CancelledError();
	if (rendered.code !== 0) throw new Error(`Could not render DVD subtitle pictures: ${rendered.stderr.slice(-300)}`);
	const available = readdirSync(dir).flatMap((name) => {
		const match = /^cue_(\d+)\.png$/.exec(name);
		return match ? [{ pts: Number(match[1]), path: join(dir, name) }] : [];
	});
	const frames = readFileSync(join(dir, "frames.txt"), "utf8")
		.split(/^frame:/m)
		.flatMap((part) => {
			const pts = /pts:(-?\d+)/.exec(part);
			const yMax = /lavfi\.signalstats\.YMAX=([\d.]+)/.exec(part);
			return pts && yMax ? [{ pts: Number(pts[1]), ink: Number(yMax[1]) > 24 }] : [];
		});
	const images: DvdImage[] = [];
	for (const [i, cue] of cues.entries()) {
		if (!frames.some((frame) => Math.abs(frame.pts - cue.pts) <= 2000 && frame.ink)) continue;
		const frame = available.find((file) => Math.abs(file.pts - cue.pts) <= 2000);
		if (!frame || !existsSync(frame.path)) continue;
		const png = readFileSync(frame.path);
		const duration = cue.durationMs > 0 && cue.durationMs < 120_000 ? cue.durationMs : 4000;
		const clear = frames.find((frame) => frame.pts > cue.pts && !frame.ink)?.pts;
		const next = cues[i + 1]?.startMs ?? Infinity;
		const endMs = Math.min(cue.startMs + duration, clear === undefined ? Infinity : Math.round(clear / 1000), next);
		if (endMs <= cue.startMs) continue;
		images.push({ startMs: cue.startMs, endMs, png, hash: createHash("sha1").update(png).digest("hex") });
	}
	if (images.length < cues.length * 0.9) throw new Error(`Rendered only ${images.length} of ${cues.length} DVD subtitle pictures`);
	return images;
}
