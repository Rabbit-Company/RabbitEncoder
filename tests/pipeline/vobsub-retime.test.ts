import { describe, expect, it } from "bun:test";
import { canRetimeVobSub, retimeVobSubIndex } from "../../src/pipeline/vobsub-retime";

describe("VobSub timing", () => {
	it("moves index timestamps across small changes in audio lag without changing byte positions", () => {
		const map = {
			scale: 1,
			pieces: [
				{ fromMs: 0, offsetMs: -1000 },
				{ fromMs: 5000, offsetMs: -900 },
			],
		};
		const index = "# VobSub index file, v7\nid: fr, index: 0\ntimestamp: 00:00:02:000, filepos: 000000000\ntimestamp: 00:00:06:000, filepos: 000001000\n";
		expect(canRetimeVobSub(map)).toBe(true);
		expect(retimeVobSubIndex(index, map, 6000)).toContain("timestamp: 00:00:01:000, filepos: 000000000");
		expect(retimeVobSubIndex(index, map, 6000)).toContain("timestamp: 00:00:05:100, filepos: 000001000");
	});

	it("rejects large source cuts that could leave cues in the wrong scene", () => {
		const map = {
			scale: 1,
			pieces: [
				{ fromMs: 0, offsetMs: 0 },
				{ fromMs: 5000, offsetMs: -5000 },
			],
		};
		expect(canRetimeVobSub(map)).toBe(false);
		expect(
			canRetimeVobSub({
				...map,
				pieces: [
					{ fromMs: 0, offsetMs: 0 },
					{ fromMs: 5000, offsetMs: 5000 },
				],
			}),
		).toBe(true);
	});
});
