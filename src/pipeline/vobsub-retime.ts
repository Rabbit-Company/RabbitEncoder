import { offsetAt, type TimeMap } from "../subsearch/cues";

/** Index timestamps can follow inserted target footage and small backward timing changes. */
export function canRetimeVobSub(map: TimeMap): boolean {
	return map.scale > 0 && map.pieces.every((piece, i) => i === 0 || piece.offsetMs - map.pieces[i - 1]!.offsetMs >= -2000);
}

/** Move VobSub cue starts while keeping their byte offsets into the companion .sub file. */
export function retimeVobSubIndex(index: string, map: TimeMap, endMs: number): string {
	if (!canRetimeVobSub(map)) throw new Error("VobSub timing has a scene cut that cannot be safely retimed");
	let cues = 0;
	let previousMs = -1;
	const result = index.replace(/^timestamp: (\d{2}):(\d{2}):(\d{2}):(\d{3}), filepos: ([0-9a-f]+).*$/gim, (line, h, m, s, ms) => {
		const sourceMs = (+h * 3600 + +m * 60 + +s) * 1000 + +ms;
		const targetMs = Math.round(sourceMs * map.scale + offsetAt(map, sourceMs));
		if (targetMs < 0 || targetMs >= endMs) return "";
		if (targetMs <= previousMs) throw new Error("VobSub timing would put subtitles out of order");
		previousMs = targetMs;
		cues++;
		const hours = Math.floor(targetMs / 3_600_000);
		const minutes = Math.floor(targetMs / 60_000) % 60;
		const seconds = Math.floor(targetMs / 1000) % 60;
		const millis = targetMs % 1000;
		return line.replace(
			/^timestamp: \d{2}:\d{2}:\d{2}:\d{3}/,
			`timestamp: ${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}:${String(millis).padStart(3, "0")}`,
		);
	});
	if (!cues) throw new Error("No VobSub cues remain after retiming");
	return result;
}
