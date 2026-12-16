import type {
	ReleaseAudioCandidate,
	ReleaseAudioCell,
	ReleaseAudioChoice,
	ReleaseAudioMapping,
	ReleaseAudioRow,
	ReleaseAudioScan,
	ReleaseCheck,
} from "../types";
import { createReleaseAudioJobs, fetchReleaseAudioScan, fetchReleaseCheck } from "../api/client";
import { buttonById, byId, inputById } from "../shared/dom";
import { errorMessage } from "../shared/errors";
import { openMkvVideosPicker, openRepairFolderPicker } from "./repair";
import { update } from "./polling";
import {
	checkAllHtml,
	checkAllTiming,
	checkTiming,
	pairingView,
	pickRelease,
	shiftBelow,
	shiftButton,
	sourcePickers,
	type LastPick,
	type PairingView,
} from "./release-pairing";

const MAX_RELEASE_FOLDERS = 10;

/** A folder of videos, or the videos chosen one by one. Only one of them is set. */
let targetDir = "";
let targetVideos: string[] = [];
/** Release folders and files, each folder with the numbering offset typed for it, empty for automatic. */
let releaseDirs: Array<{ path: string; offset: string; file?: boolean }> = [];
let scan: ReleaseAudioScan | null = null;
/** What each cell takes, by episode then column: a candidate's id, or "" to leave the cell as the video has it. */
let selections = new Map<string, Map<string, string>>();
/** With more than one track per language: by episode then column, the candidates to add and the video's own tracks to keep. */
let picks = new Map<string, Map<string, { add: string[]; keep: number[] }>>();
/** Track mappings by language tag and name. They outlive a scan, so reading the releases again keeps them. */
let mappings = new Map<string, ReleaseAudioMapping>();
let mappingsOpen = false;
/** Columns turned off, which no episode takes. */
let excluded = new Set<string>();
let checks = new Map<string, { loading: boolean; results?: ReleaseCheck[]; error?: string }>();
let scanning = false;
/** The folders the grid was read with. Other ones make it stale. */
let scannedWith = "";
let rescanQueued = false;
/** Releases picked by hand, by video. They outlive a scan and replace what pairing found. */
let chosenReleases = new Map<string, string[]>();
let lastPick: LastPick = null;
/** Labels of the releases and encodes, made once per render. */
let view: PairingView = pairingView([], []);

const escapeHtml = (value: unknown): string =>
	String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const KIND_NAMES: Record<string, string> = { main: "Main", commentary: "Commentary", descriptive: "Audio Description", karaoke: "Karaoke" };
const mappingId = (language: string, title: string): string => `${language}\n${title}`;
const mappingList = (): ReleaseAudioMapping[] => [...mappings.values()].filter((m) => m.kind || m.as);
const candidateId = (c: Pick<ReleaseAudioCandidate, "sourcePath" | "trackId">): string => `${c.trackId}\n${c.sourcePath}`;

function setError(message: string): void {
	const error = byId("release-audio-error");
	error.textContent = message;
	error.style.display = message ? "" : "none";
}

const currentOptions = () => ({
	...(targetDir ? { targetDir } : { targets: targetVideos }),
	sourceDirs: releaseDirs.map((dir) => ({ path: dir.path, ...(dir.offset.trim() ? { offset: Number(dir.offset) } : {}) })),
	overrides: [...chosenReleases].map(([targetPath, sourcePaths]) => ({ targetPath, sourcePaths })),
	mappings: mappingList(),
});
const isStale = () => !!scan && scannedWith !== JSON.stringify(currentOptions());

function folderHtml(path: string): string {
	return `<span class="repair-file-name" title="${escapeHtml(path)}">${escapeHtml(fileName(path))}</span><span class="repair-file-folder">${escapeHtml(path)}</span>`;
}

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));

function targetHtml(): string {
	if (targetDir) return folderHtml(targetDir);
	if (targetVideos.length === 1)
		return `<span class="repair-file-name" title="${escapeHtml(targetVideos[0])}">${escapeHtml(fileName(targetVideos[0]!))}</span><span class="repair-file-folder">${escapeHtml(folderOf(targetVideos[0]!))}</span>`;
	if (targetVideos.length) {
		const folders = [...new Set(targetVideos.map(folderOf))];
		return `<span class="repair-file-name" title="${escapeHtml(targetVideos.map(fileName).join("\n"))}">${targetVideos.length} videos</span><span class="repair-file-folder">${escapeHtml(folders.length === 1 ? folders[0] : `${folders.length} folders`)}</span>`;
	}
	return '<span class="repair-file-empty">No videos selected</span>';
}

function renderFolders(): void {
	byId("release-audio-target-selection").innerHTML = targetHtml();
	byId("release-audio-sources").innerHTML = releaseDirs.length
		? releaseDirs
				.map(
					(dir, i) => `<div class="release-subs-source">
						<div class="repair-file-selection">${dir.file ? `<span class="repair-file-name" title="${escapeHtml(dir.path)}">${escapeHtml(fileName(dir.path))}</span><span class="repair-file-folder">${escapeHtml(folderOf(dir.path))}</span>` : folderHtml(dir.path)}</div>
						${
							dir.file
								? ""
								: `<label class="release-subs-offset" title="What the release adds to each episode number, such as 12 when S02E01 is episode 13 of the release, or -1 when every episode is paired one too far. It replaces the automatic pairing for this folder. Empty pairs from the file names.">Offset
							<input type="number" min="-5000" max="5000" class="repair-input" data-release-offset="${i}" placeholder="auto" value="${escapeHtml(dir.offset)}">
						</label>`
						}
						<button class="btn btn-ghost btn-sm" type="button" data-release-remove-dir="${i}">Remove</button>
					</div>`,
				)
				.join("")
		: '<span class="repair-file-empty">No releases added</span>';
	buttonById("release-audio-add-source-btn").disabled = releaseDirs.length >= MAX_RELEASE_FOLDERS;
	buttonById("release-audio-add-source-file-btn").disabled = releaseDirs.length >= MAX_RELEASE_FOLDERS;
	byId("release-audio-pick-videos-btn").textContent = targetVideos.length ? "Change videos..." : "Choose videos...";
	const button = buttonById("release-audio-scan-btn");
	button.disabled = scanning || !(targetDir || targetVideos.length) || !releaseDirs.length;
	button.textContent = scanning ? "Reading releases..." : scan ? "Read releases again" : "Read releases";
}

function selectionOf(row: ReleaseAudioRow, cell: ReleaseAudioCell): string {
	if (excluded.has(cell.key)) return "";
	return selections.get(row.targetPath)?.get(cell.key) ?? (cell.chosen[0] ? candidateId(cell.chosen[0]) : "");
}

const severalPerLanguage = (): boolean => inputById("release-audio-several").checked;

/** What a cell takes with more than one track per language, starting from what one track would take. */
function picksOf(row: ReleaseAudioRow, cell: ReleaseAudioCell): { add: string[]; keep: number[] } {
	if (excluded.has(cell.key)) return { add: [], keep: cell.have.map((h) => h.trackId) };
	const stored = picks.get(row.targetPath)?.get(cell.key);
	if (stored) return stored;
	const selected = selectionOf(row, cell);
	return { add: selected ? [selected] : [], keep: selected ? [] : cell.have.map((h) => h.trackId) };
}

/** The track name first, as releases often share one credit, such as two English dubs of one Blu-ray. */
function candidateLabel(c: ReleaseAudioCandidate): string {
	const source = c.credit ?? fileName(c.sourcePath);
	const title = c.title.trim();
	const showSource = !title || !title.toLowerCase().includes(source.toLowerCase());
	return [title, showSource ? source : "", c.format].filter(Boolean).join(" · ");
}

function cellState(cell: ReleaseAudioCell, selected: string): "missing" | "have" | "add" | "replace" | "skip" {
	if (!cell.candidates.length) return cell.have.length ? "have" : "missing";
	if (!selected) return cell.have.length ? "have" : "skip";
	return cell.have.length ? "replace" : "add";
}

function renderCell(row: ReleaseAudioRow, rowIndex: number, cell: ReleaseAudioCell): string {
	const selected = selectionOf(row, cell);
	const state = cellState(cell, selected);
	const haveTitles = cell.have.map((h) => [h.format, h.title].filter(Boolean).join(", ")).join("\n");
	if (!cell.candidates.length) {
		return state === "have"
			? `<td class="release-cell is-have" title="${escapeHtml(haveTitles)}">✓</td>`
			: '<td class="release-cell is-missing" title="No file has it">—</td>';
	}
	if (severalPerLanguage()) return renderPicksCell(row, rowIndex, cell, haveTitles);
	const options = [
		`<option value="" ${selected ? "" : "selected"}>${cell.have.length ? "✓ Keep" : "Don't add"}</option>`,
		...cell.candidates.map((c) => {
			const label = `${cell.have.length ? "Replace with " : ""}${candidateLabel(c)}`;
			const id = candidateId(c);
			return `<option value="${escapeHtml(id)}" ${id === selected ? "selected" : ""} title="${escapeHtml(`${c.title || "Untitled"}\n${fileName(c.sourcePath)}`)}">${escapeHtml(label)}</option>`;
		}),
	].join("");
	const title = [cell.have.length ? `The video has: ${haveTitles}` : "", `${cell.candidates.length} release track${cell.candidates.length === 1 ? "" : "s"}`]
		.filter(Boolean)
		.join("\n");
	return `<td class="release-cell is-${state}" title="${escapeHtml(title)}">
		<select class="select-input release-cell-select" data-release-row="${rowIndex}" data-release-key="${escapeHtml(cell.key)}" ${excluded.has(cell.key) ? "disabled" : ""}>${options}</select>
	</td>`;
}

/** A tick for each track of the video to keep and each release track to add. */
function renderPicksCell(row: ReleaseAudioRow, rowIndex: number, cell: ReleaseAudioCell, haveTitles: string): string {
	const { add, keep } = picksOf(row, cell);
	const off = excluded.has(cell.key);
	const replaced = add.length > 0 && keep.length < cell.have.length;
	const state = !add.length ? (cell.have.length ? "have" : "skip") : replaced ? "replace" : "add";
	const attrs = `data-release-picks-row="${rowIndex}" data-release-key="${escapeHtml(cell.key)}"`;
	const own = cell.have.map((h) => {
		const label = [h.title || "Untitled", h.format].filter(Boolean).join(" · ");
		// Without a track to add nothing changes, so the video's own tracks stay.
		return `<label class="release-cell-pick" title="${add.length ? "Keep this track of the video" : "Tick a release track to replace this one"}"><input type="checkbox" ${attrs} data-release-keep="${h.trackId}" ${!add.length || keep.includes(h.trackId) ? "checked" : ""} ${off || !add.length ? "disabled" : ""}> <span>Keep ${escapeHtml(label)}</span></label>`;
	});
	const added = cell.candidates.map((c) => {
		const id = candidateId(c);
		return `<label class="release-cell-pick" title="${escapeHtml(`${c.title || "Untitled"}\n${fileName(c.sourcePath)}`)}"><input type="checkbox" ${attrs} data-release-add="${escapeHtml(id)}" ${add.includes(id) ? "checked" : ""} ${off ? "disabled" : ""}> <span>${escapeHtml(candidateLabel(c))}</span></label>`;
	});
	const title = cell.have.length ? `The video has: ${haveTitles}` : `${cell.candidates.length} release track${cell.candidates.length === 1 ? "" : "s"}`;
	return `<td class="release-cell is-${state}" title="${escapeHtml(title)}"><div class="release-cell-picks">${[...own, ...added].join("")}</div></td>`;
}

function renderCheck(row: ReleaseAudioRow): string {
	const check = checks.get(row.targetPath);
	if (!check) return "";
	if (check.loading) return '<div class="release-check">Comparing the audio...</div>';
	if (check.error) return `<div class="release-check repair-pair-none">${escapeHtml(check.error)}</div>`;
	return (check.results ?? [])
		.map(
			(r) =>
				`<div class="release-check ${r.matched ? "is-matched" : "repair-pair-none"}" title="${escapeHtml(fileName(r.sourcePath))}">${r.matched ? "✓" : "✗"} ${escapeHtml(view.labels.get(r.sourcePath) ?? fileName(r.sourcePath).slice(0, 28))}: ${escapeHtml(r.detail)}</div>`,
		)
		.join("");
}

function renderRow(row: ReleaseAudioRow, rowIndex: number): string {
	const sources = row.sources.length
		? sourcePickers(view, row, rowIndex, scanning)
		: '<div class="repair-pair-warning">No release of this episode was found.</div>';
	const check = checks.get(row.targetPath);
	return `<tr>
		<th class="release-row-head" scope="row">
			<div class="repair-file-name" title="${escapeHtml(row.targetPath)}">${escapeHtml(row.targetName)}</div>
			${sources}
			<div class="release-row-actions">
				<button class="btn btn-ghost btn-sm" type="button" data-release-pick="${rowIndex}" ${scanning ? "disabled" : ""}>${row.sources.length ? "Change release..." : "Choose release..."}</button>
				${chosenReleases.has(row.targetPath) ? `<button class="btn btn-ghost btn-sm" type="button" data-release-auto="${rowIndex}" ${scanning ? "disabled" : ""} title="Pair this episode from the release folders again">Automatic</button>` : ""}
				${shiftButton(lastPick, row, rowIndex, scan?.rows ?? [], scanning)}
				${row.sources.length ? `<button class="btn btn-ghost btn-sm" type="button" data-release-check="${rowIndex}" ${check?.loading ? "disabled" : ""}>Check timing</button>` : ""}
			</div>
			${renderCheck(row)}
		</th>
		${row.cells.map((cell) => renderCell(row, rowIndex, cell)).join("")}
	</tr>`;
}

/** What queueing would send: every cell a release can fill, as the grid shows it. */
function plannedRows() {
	if (!scan) return [];
	return scan.rows
		.filter((row) => row.sources.length || row.retags?.length)
		.map((row) => {
			const choices: Record<string, ReleaseAudioChoice | null> = {};
			let changes = 0;
			for (const cell of row.cells) {
				if (!cell.candidates.length) continue;
				if (severalPerLanguage()) {
					const { add, keep } = picksOf(row, cell);
					const tracks = cell.candidates.filter((c) => add.includes(candidateId(c))).map((c) => ({ sourcePath: c.sourcePath, trackId: c.trackId }));
					choices[cell.key] = tracks.length ? { tracks, keep } : null;
					changes += tracks.length;
					continue;
				}
				const selected = selectionOf(row, cell);
				const picked = selected ? cell.candidates.find((c) => candidateId(c) === selected) : undefined;
				choices[cell.key] = picked ? { sourcePath: picked.sourcePath, trackId: picked.trackId } : null;
				if (picked) changes++;
			}
			return { targetPath: row.targetPath, sourcePaths: row.sources.map((s) => s.path), choices, changes, retags: row.retags?.length ?? 0 };
		});
}

function renderGrid(): void {
	const grid = byId("release-audio-grid");
	if (!scan) {
		grid.innerHTML = '<div class="repair-empty">Choose a folder of videos or single videos, and at least one release folder or file, then read them.</div>';
		byId("release-audio-summary").textContent = "";
		byId("release-audio-unmatched").innerHTML = "";
		renderMappings();
		renderQueueButton();
		return;
	}
	renderMappings();
	const head = scan.columns
		.map(
			(col) =>
				`<th class="release-col${excluded.has(col.key) ? " is-excluded" : ""}" scope="col"><label title="Take ${escapeHtml(col.label)} audio from the releases"><input type="checkbox" data-release-column="${escapeHtml(col.key)}" ${excluded.has(col.key) ? "" : "checked"}> ${escapeHtml(col.label)}</label></th>`,
		)
		.join("");
	view = pairingView(scan.rows, scan.releaseFiles ?? []);
	grid.innerHTML = scan.rows.length
		? `${checkAllHtml(scan.rows, checks)}<table class="release-grid"><thead><tr><th class="release-row-head" scope="col">Episode</th>${head}</tr></thead><tbody>${scan.rows.map(renderRow).join("")}</tbody></table>`
		: '<div class="repair-empty">There are no MKV files to add audio to.</div>';

	const planned = plannedRows();
	const tracks = planned.reduce((n, r) => n + r.changes, 0);
	const retagged = planned.reduce((n, r) => n + r.retags, 0);
	const episodes = planned.filter((r) => r.changes || r.retags).length;
	const unpaired = scan.rows.filter((row) => !row.sources.length).length;
	const parts = [`${tracks} track${tracks === 1 ? "" : "s"} for ${episodes} of ${scan.rows.length} episode${scan.rows.length === 1 ? "" : "s"}`];
	if (retagged) parts.push(`${retagged} track${retagged === 1 ? "" : "s"} of the videos retagged`);
	if (unpaired) parts.push(`${unpaired} without a release`);
	if (isStale()) parts.push("the folders changed, read the releases again");
	byId("release-audio-summary").textContent = parts.join(" | ");
	// With videos chosen one by one, the other episodes of a release folder are left out on purpose.
	byId("release-audio-unmatched").innerHTML =
		scan.unmatchedSources.length && targetDir
			? `<details class="repair-layout-files"><summary>${scan.unmatchedSources.length} release file${scan.unmatchedSources.length === 1 ? "" : "s"} matched no video</summary>${scan.unmatchedSources.map((p) => `<div>${escapeHtml(fileName(p))}</div>`).join("")}</details>`
			: "";
	renderQueueButton();
}

function renderQueueButton(): void {
	const button = buttonById("release-audio-queue-btn");
	const episodes = plannedRows().filter((r) => r.changes || r.retags).length;
	button.textContent = episodes ? `Queue ${episodes} episode${episodes === 1 ? "" : "s"}` : "Queue episodes";
	button.disabled = !episodes || isStale() || scanning;
}

export function openReleaseAudio(): void {
	setError("");
	renderFolders();
	renderGrid();
	byId("release-audio-modal").style.display = "";
}

/** Every audio track the videos and releases have, to say what one really is when its tag or name misleads. */
function renderMappings(): void {
	const box = byId("release-audio-mapping");
	if (!scan?.tracks?.length) {
		box.innerHTML = "";
		return;
	}
	const mapped = mappingList().length;
	const rows = scan.tracks
		.map((track, i) => {
			const mapping = mappings.get(mappingId(track.language, track.title));
			const name = escapeHtml(track.title || "Untitled");
			const tag = escapeHtml(track.language || "und");
			const kinds = Object.entries(KIND_NAMES)
				.map(([kind, label]) => `<option value="${kind}" ${mapping?.kind === kind ? "selected" : ""}>${label}</option>`)
				.join("");
			const found = [
				track.releases ? `${track.releases} release file${track.releases === 1 ? "" : "s"}` : "",
				track.videos ? `${track.videos} video${track.videos === 1 ? "" : "s"}` : "",
			]
				.filter(Boolean)
				.join(", ");
			return `<tr class="${mapping?.kind || mapping?.as ? "is-mapped" : ""}">
				<td><div class="release-mapping-title">${name}</div><div class="release-mapping-meta">${tag} · ${escapeHtml(track.format)}</div></td>
				<td class="release-mapping-found">${escapeHtml(found)}</td>
				<td><select class="select-input" data-map-kind="${i}" aria-label="Type of ${name}">
					<option value="">Auto (${escapeHtml(KIND_NAMES[track.kind] ?? track.kind)})</option>${kinds}<option value="ignore" ${mapping?.kind === "ignore" ? "selected" : ""}>Leave out</option>
				</select></td>
				<td><input class="repair-input" data-map-language="${i}" value="${escapeHtml(mapping?.as ?? "")}" maxlength="35" data-language-picker="single" data-language-codes="tag" data-language-empty="Keep ${tag}" aria-label="Language of ${name}"></td>
			</tr>`;
		})
		.join("");
	box.innerHTML = `<details class="release-subs-mapping" ${mappingsOpen || mapped ? "open" : ""}>
		<summary>Track types${mapped ? ` · ${mapped} mapped` : ""}</summary>
		<p class="repair-subtitle">Set what a track is when it is tagged or named wrong, such as an English dub tagged Japanese, or a commentary without its flag. A choice applies to every episode with a track of that language and name, in the releases and the videos. Added tracks get the language and type you set, tracks of the videos are retagged, and releases are synced by the corrected languages. The releases are then read again.</p>
		<div class="release-mapping-scroll"><table class="release-grid release-mapping-table">
			<thead><tr><th scope="col">Track</th><th scope="col">Found in</th><th scope="col">Type</th><th scope="col">Language tag</th></tr></thead>
			<tbody>${rows}</tbody>
		</table></div>
	</details>`;
}

export function handleReleaseAudioMappingToggle(event: Event): void {
	if (event.target instanceof HTMLDetailsElement) mappingsOpen = event.target.open;
}

export function handleReleaseAudioMappingChange(event: Event): void {
	const element = event.target;
	if (!scan || !(element instanceof HTMLSelectElement || element instanceof HTMLInputElement)) return;
	const index = element.dataset.mapKind ?? element.dataset.mapLanguage;
	const track = index === undefined ? undefined : scan.tracks[Number(index)];
	if (!track) return;
	const id = mappingId(track.language, track.title);
	const mapping: ReleaseAudioMapping = { ...(mappings.get(id) ?? { language: track.language, title: track.title }) };
	if (element.dataset.mapKind !== undefined) {
		if (element.value) mapping.kind = element.value;
		else delete mapping.kind;
	} else {
		const tag = element.value.trim();
		if (tag && tag !== track.language) mapping.as = tag;
		else delete mapping.as;
	}
	if (mapping.kind || mapping.as) mappings.set(id, mapping);
	else mappings.delete(id);
	mappingsOpen = true;
	void scanReleaseAudio(true);
}

/** Switching between one and several tracks per language only changes how the grid offers them. */
export function handleReleaseAudioSeveralChange(): void {
	renderGrid();
}

export function closeReleaseAudio(): void {
	byId("release-audio-modal").style.display = "none";
}

export function closeReleaseAudioIfOutside(event: MouseEvent): void {
	if (event.target === byId("release-audio-modal")) closeReleaseAudio();
}

export function pickReleaseAudioTargetFolder(): void {
	openRepairFolderPicker((path) => {
		targetDir = path;
		targetVideos = [];
		renderFolders();
		renderGrid();
	});
}

/** One episode, a few, or every video of a folder, chosen in the picker. */
export function pickReleaseAudioTargetVideos(): void {
	openMkvVideosPicker(targetVideos, "Choose videos to add audio to", (paths) => {
		targetVideos = paths;
		targetDir = "";
		renderFolders();
		renderGrid();
	});
}

/** Release files added one by one, such as the one release of a movie in a folder of others. */
export function addReleaseAudioSourceFiles(): void {
	openMkvVideosPicker([], "Choose release files", (paths) => {
		for (const path of paths)
			if (!releaseDirs.some((dir) => dir.path === path) && releaseDirs.length < MAX_RELEASE_FOLDERS) releaseDirs.push({ path, offset: "", file: true });
		renderFolders();
		renderGrid();
	});
}

export function addReleaseAudioSourceFolder(): void {
	openRepairFolderPicker((path) => {
		if (!releaseDirs.some((dir) => dir.path === path) && releaseDirs.length < MAX_RELEASE_FOLDERS) releaseDirs.push({ path, offset: "" });
		renderFolders();
		renderGrid();
	});
}

export function handleReleaseAudioSourcesClick(event: MouseEvent): void {
	const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-release-remove-dir]") : null;
	if (!button) return;
	releaseDirs.splice(Number(button.dataset.releaseRemoveDir), 1);
	renderFolders();
	renderGrid();
}

/** Typing an offset only marks the grid stale, so the field keeps its focus. */
export function handleReleaseAudioSourcesInput(event: Event): void {
	const input = event.target;
	if (!(input instanceof HTMLInputElement) || input.dataset.releaseOffset === undefined) return;
	const dir = releaseDirs[Number(input.dataset.releaseOffset)];
	if (!dir) return;
	dir.offset = input.value;
	renderGrid();
}

/** Leaving the offset field, or Enter in it, reads the releases again with it. */
export function handleReleaseAudioSourcesChange(event: Event): void {
	const input = event.target;
	if (!(input instanceof HTMLInputElement) || input.dataset.releaseOffset === undefined || !scan) return;
	checks = new Map();
	lastPick = null;
	void scanReleaseAudio(true);
}

/** With keep, the picks and turned off columns stay, as after choosing an episode's release by hand. */
export async function scanReleaseAudio(keep = false): Promise<void> {
	if (scanning) {
		rescanQueued = true;
		return;
	}
	setError("");
	scanning = true;
	renderFolders();
	renderGrid();
	const options = currentOptions();
	try {
		scan = await fetchReleaseAudioScan(options);
		scannedWith = JSON.stringify(options);
		if (keep === true) {
			// Another release offers other tracks, so drop picks a cell no longer has.
			for (const row of scan.rows) {
				const byKey = selections.get(row.targetPath);
				if (!byKey) continue;
				for (const [key, value] of byKey) {
					const cell = row.cells.find((c) => c.key === key);
					if (value && !cell?.candidates.some((c) => candidateId(c) === value)) byKey.delete(key);
				}
			}
			for (const row of scan.rows) {
				const byKey = picks.get(row.targetPath);
				if (!byKey) continue;
				for (const [key, value] of byKey) {
					const cell = row.cells.find((c) => c.key === key);
					value.add = value.add.filter((id) => cell?.candidates.some((c) => candidateId(c) === id));
					value.keep = value.keep.filter((id) => cell?.have.some((h) => h.trackId === id));
				}
			}
		} else {
			selections = new Map();
			picks = new Map();
			excluded = new Set();
			checks = new Map();
			lastPick = null;
		}
	} catch (error) {
		setError(errorMessage(error));
	} finally {
		scanning = false;
		renderFolders();
		renderGrid();
	}
	if (rescanQueued) {
		rescanQueued = false;
		await scanReleaseAudio(true);
	}
}

export function handleReleaseAudioGridChange(event: Event): void {
	const element = event.target;
	if (!scan) return;
	if (element instanceof HTMLInputElement && element.dataset.releaseColumn) {
		const key = element.dataset.releaseColumn;
		if (element.checked) excluded.delete(key);
		else excluded.add(key);
		renderGrid();
		return;
	}
	if (element instanceof HTMLSelectElement && element.dataset.releaseSourceRow !== undefined) {
		const row = scan.rows[Number(element.dataset.releaseSourceRow)];
		if (!row) return;
		const { paths, pick } = pickRelease(view, row, Number(element.dataset.releaseSourceIndex), element.value);
		lastPick = pick;
		setChosenReleases(row.targetPath, paths);
		return;
	}
	if (element instanceof HTMLInputElement && element.dataset.releasePicksRow !== undefined) {
		const row = scan.rows[Number(element.dataset.releasePicksRow)];
		const cell = row?.cells.find((c) => c.key === element.dataset.releaseKey);
		if (!row || !cell) return;
		const current = picksOf(row, cell);
		const next = { add: [...current.add], keep: [...current.keep] };
		const toggle = <T>(list: T[], value: T) => (element.checked ? [...list.filter((v) => v !== value), value] : list.filter((v) => v !== value));
		if (element.dataset.releaseAdd !== undefined) next.add = toggle(next.add, element.dataset.releaseAdd);
		if (element.dataset.releaseKeep !== undefined) next.keep = toggle(next.keep, Number(element.dataset.releaseKeep));
		let byKey = picks.get(row.targetPath);
		if (!byKey) picks.set(row.targetPath, (byKey = new Map()));
		byKey.set(cell.key, next);
		renderGrid();
		return;
	}
	if (!(element instanceof HTMLSelectElement) || element.dataset.releaseRow === undefined) return;
	const row = scan.rows[Number(element.dataset.releaseRow)];
	const key = element.dataset.releaseKey;
	if (!row || !key) return;
	let byKey = selections.get(row.targetPath);
	if (!byKey) selections.set(row.targetPath, (byKey = new Map()));
	byKey.set(key, element.value);
	renderGrid();
}

/** Pairs one episode with releases chosen by hand, or with null pairs it from the release folders again. */
function setChosenReleases(targetPath: string, paths: string[] | null): void {
	if (paths && paths.length > MAX_RELEASE_FOLDERS) {
		setError(`Choose at most ${MAX_RELEASE_FOLDERS} releases for an episode.`);
		return;
	}
	if (paths) chosenReleases.set(targetPath, paths);
	else chosenReleases.delete(targetPath);
	checks.delete(targetPath);
	void scanReleaseAudio(true);
}

export async function handleReleaseAudioGridClick(event: MouseEvent): Promise<void> {
	const target = event.target instanceof Element ? event.target : null;
	const pick = target?.closest<HTMLButtonElement>("[data-release-pick]");
	const auto = target?.closest<HTMLButtonElement>("[data-release-auto]");
	if (scan && (pick || auto)) {
		const row = scan.rows[Number((pick ?? auto)!.dataset.releasePick ?? (pick ?? auto)!.dataset.releaseAuto)];
		if (!row) return;
		lastPick = null;
		if (auto) setChosenReleases(row.targetPath, null);
		else
			openMkvVideosPicker(
				row.sources.map((s) => s.path),
				`Choose releases for ${row.targetName}`,
				(paths) =>
					setChosenReleases(
						row.targetPath,
						paths.filter((path) => path !== row.targetPath),
					),
			);
		return;
	}
	const shift = target?.closest<HTMLButtonElement>("[data-release-shift]");
	if (scan && shift && lastPick) {
		for (const [targetPath, paths] of shiftBelow(view, scan.rows, Number(shift.dataset.releaseShift), lastPick)) {
			chosenReleases.set(targetPath, paths);
			checks.delete(targetPath);
		}
		lastPick = null;
		void scanReleaseAudio(true);
		return;
	}
	if (scan && target?.closest("[data-release-check-all]")) {
		await checkAllTiming(scan.rows, checks, fetchReleaseCheck, renderGrid);
		return;
	}
	const button = target?.closest<HTMLButtonElement>("[data-release-check]");
	if (!button || !scan) return;
	const row = scan.rows[Number(button.dataset.releaseCheck)];
	if (!row) return;
	checks.set(row.targetPath, { loading: true });
	renderGrid();
	await checkTiming(row, checks, fetchReleaseCheck);
	renderGrid();
}

export async function queueReleaseAudio(): Promise<void> {
	const rows = plannedRows().filter((r) => r.changes || r.retags);
	if (!rows.length) return;
	setError("");
	const button = buttonById("release-audio-queue-btn");
	button.disabled = true;
	button.textContent = "Queueing...";
	try {
		await createReleaseAudioJobs({
			rows: rows.map(({ changes: _changes, retags: _retags, ...row }) => row),
			replaceTarget: byId<HTMLSelectElement>("release-audio-save-mode").value === "existing",
			applySettings: inputById("release-audio-apply").checked,
			mappings: mappingList(),
		});
		closeReleaseAudio();
		await update();
	} catch (error) {
		setError(errorMessage(error));
		renderQueueButton();
	}
}
