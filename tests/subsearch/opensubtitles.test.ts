import { afterEach, expect, it } from "bun:test";
import { searchOpenSubtitles } from "../../src/subsearch/opensubtitles";
import { candidateCredit } from "../../src/subsearch/naming";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

it("reads a separate translator from OpenSubtitles search results", async () => {
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/login")) return Response.json({ token: "test-token", base_url: "api.opensubtitles.com" });
		return Response.json({
			total_pages: 1,
			data: [
				{
					attributes: {
						language: "fa",
						release: "Mashle-01[480p]-Mock-raws",
						uploader: { name: "Uploader" },
						translator: { name: "FableSubs" },
						files: [{ file_id: 1, file_name: "mashle.srt" }],
					},
				},
				{
					attributes: {
						language: "fa",
						release: "Show [1080p]",
						uploader: { name: "Other" },
						translator: "Translator Two",
						files: [{ file_id: 2, file_name: "show.srt" }],
					},
				},
				{ attributes: { language: "fa", release: "Show [480p]", uploader: { name: "Fallback" }, files: [{ file_id: 3, file_name: "fallback.srt" }] } },
			],
		});
	}) as typeof fetch;
	const results = await searchOpenSubtitles(
		{ apiKey: "test", username: "translator-test", password: "test" },
		{ kind: "movie", title: "Mashle", sources: [] },
		["fa"],
		null,
	);
	expect(results.map((r) => r.translator)).toEqual(["FableSubs", "Translator Two", ""]);
	expect(results.map((r) => candidateCredit(r.release, r.uploader, r.fileName, r.provider, r.translator))).toEqual(["FableSubs", "Translator Two", "Fallback"]);
});
