import { describe, expect, it } from "bun:test";
import { judgeAudioTiming, pickTimingReference } from "../../src/pipeline/audio-timing";
import { concat, envelope } from "../sync/noise";

const SEC = 100;

/** A dub: the music and effects every dub shares, with speech of its own on top. */
function dub(shared: Float32Array, seed: number): Float32Array {
	const speech = envelope(shared.length, seed);
	return shared.map((value, i) => value * 0.7 + speech[i]! * 0.3);
}

describe("judgeAudioTiming", () => {
	const shared = envelope(300 * SEC, 1);
	const reference = dub(shared, 2);
	const track = dub(shared, 3);

	it("takes two dubs that start together as in sync", () => {
		const judged = judgeAudioTiming(reference, track);
		expect(judged.status).toBe("synced");
		expect(judged.map).toBeUndefined();
		expect(judged.matchAfter).toBeGreaterThan(0.6);
	});

	it("moves a dub that plays late back by what it is late", () => {
		const judged = judgeAudioTiming(reference, concat(envelope(150, 9), track));
		expect(judged.status).toBe("off");
		expect(judged.map).toEqual({ scale: 1, pieces: [{ fromMs: 0, offsetMs: -1500 }] });
		expect(judged.removed).toBeUndefined();
		expect(judged.matchAfter! - judged.matchBefore!).toBeGreaterThan(0.3);
	});

	it("moves a dub that plays early forward", () => {
		const judged = judgeAudioTiming(reference, track.slice(70));
		expect(judged.status).toBe("off");
		expect(judged.map).toEqual({ scale: 1, pieces: [{ fromMs: 0, offsetMs: 700 }] });
	});

	it("leaves a few frames between two mixes alone", () => {
		expect(judgeAudioTiming(reference, concat(envelope(6, 9), track)).status).toBe("synced");
	});

	it("counts where each track starts in the file", () => {
		// The track's audio is 1.5 s late, but the file starts it 1.5 s early, so both play together.
		expect(judgeAudioTiming(reference, concat(envelope(150, 9), track), 0, -1500).status).toBe("synced");
		// The same audio in both tracks, with one started 2 s into the file.
		const judged = judgeAudioTiming(reference, track, 0, 2000);
		expect(judged.status).toBe("off");
		expect(judged.map).toEqual({ scale: 1, pieces: [{ fromMs: 0, offsetMs: -2000 }] });
	});

	it("does not move a track of other audio", () => {
		const judged = judgeAudioTiming(reference, envelope(300 * SEC, 7));
		expect(judged.status).toBe("unsure");
		expect(judged.map).toBeUndefined();
		expect(judged.note).toContain("does not match the reference");
	});

	it("names the scene a track has and the reference lacks", () => {
		const a = envelope(200 * SEC, 1);
		const extra = envelope(30 * SEC, 5);
		const c = envelope(200 * SEC, 6);
		const judged = judgeAudioTiming(concat(a, c), concat(a, extra, c));
		expect(judged.status).toBe("off");
		expect(judged.map!.pieces).toHaveLength(2);
		expect(judged.map!.pieces[1]!.offsetMs).toBe(-30_000);
		expect(judged.removed).toHaveLength(1);
	});
});

describe("pickTimingReference", () => {
	const tracks = [
		{ id: 1, language: "jpn" },
		{ id: 2, language: "en" },
		{ id: 3, language: "eng" },
	];

	it("takes the first track unless a language or a track is asked for", () => {
		expect(pickTimingReference(tracks).track.id).toBe(1);
		expect(pickTimingReference(tracks, { language: "eng" })).toEqual({ track: tracks[1]! });
		expect(pickTimingReference(tracks, { trackId: 3 }).track.id).toBe(3);
	});

	it("falls back to the first track, and says so, when the language is missing", () => {
		const picked = pickTimingReference(tracks, { language: "ger" });
		expect(picked.track.id).toBe(1);
		expect(picked.note).toContain("No ger audio track");
	});

	it("refuses a track the video does not have", () => {
		expect(() => pickTimingReference(tracks, { trackId: 9 })).toThrow("no longer has audio track 9");
	});
});
