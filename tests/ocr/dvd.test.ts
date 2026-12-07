import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { run } from "../../src/core/process";
import { readDvdImages } from "../../src/ocr/dvd";
import { isOcrPictureCodec, unreadPictureTracks } from "../../src/ocr/ocr";
import type { SubtitleStreamInfo } from "../../src/core/types";
import { buildPgs } from "../fixtures/pgs";
import { getDefaultJobSettings } from "../../src/core/config";
import { ocrPictureTrack } from "../../src/ocr/ocr";
import { styleSource } from "../../src/translate/translate-step";
import { DEFAULT_STYLE_APPEARANCE } from "../../src/subtitles/subtitle-style";

const hasTools = !!Bun.which("ffmpeg") && !!Bun.which("ffprobe");

describe("DVD subtitle OCR input", () => {
	it("selects VobSub alongside PGS and skips languages already available as text", () => {
		expect(isOcrPictureCodec("dvd_subtitle")).toBe(true);
		expect(isOcrPictureCodec("hdmv_pgs_subtitle")).toBe(true);
		const streams = [
			{ index: 1, codec: "dvd_subtitle", language: "fra" },
			{ index: 2, codec: "hdmv_pgs_subtitle", language: "eng" },
			{ index: 3, codec: "ass", language: "eng" },
		] as SubtitleStreamInfo[];
		expect(unreadPictureTracks(streams).map((stream) => stream.index)).toEqual([1]);
	});

	(hasTools ? it : it.skip)("renders a DVD subtitle bitmap with its packet timing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rabbit-dvd-ocr-"));
		const realFetch = globalThis.fetch;
		try {
			const width = 100;
			const height = 32;
			const sup = join(dir, "source.sup");
			const mkv = join(dir, "dvd.mkv");
			writeFileSync(
				sup,
				buildPgs([
					{
						startMs: 1000,
						endMs: 2500,
						bitmap: {
							width,
							height,
							luma: new Uint8Array(width * height).fill(240),
							alpha: new Uint8Array(width * height).fill(255),
						},
					},
				]),
			);
			const converted = await run(["ffmpeg", "-v", "error", "-i", sup, "-c:s", "dvdsub", mkv]);
			expect(converted.code).toBe(0);
			const images = await readDvdImages(mkv, 0, dir);
			expect(images).toHaveLength(1);
			expect(images[0]!.endMs).toBeGreaterThan(images[0]!.startMs);
			expect([...images[0]!.png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

			globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: "Bonjour." }, finish_reason: "stop" }] })) as unknown as typeof fetch;
			const settings = { ...getDefaultJobSettings(), ocrBaseUrl: "http://ocr.example/v1", ocrModel: "mock", convertSrtToAss: true };
			const srt = await ocrPictureTrack({
				inputPath: mkv,
				stream: { index: 0, codec: "dvd_subtitle", language: "fra" } as SubtitleStreamInfo,
				tempDir: dir,
				settings,
			});
			expect(srt).toContain("Bonjour.");
			const srtPath = join(dir, "read.srt");
			writeFileSync(srtPath, srt);
			const styled = await styleSource(srtPath, "subrip", "full", settings, { ...DEFAULT_STYLE_APPEARANCE, fontName: settings.fontGroup }, dir, 0);
			expect(styled.format).toBe("ass");
			expect(styled.content).toContain("Bonjour.");
		} finally {
			globalThis.fetch = realFetch;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
