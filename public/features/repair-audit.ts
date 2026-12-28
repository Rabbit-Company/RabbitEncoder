import type {
	AudioTimingFile,
	AudioTimingReference,
	AudioTimingSync,
	AudioTimingTrack,
	RepairAuditAudioMetadata,
	RepairAuditFile,
	RepairAuditLanguage,
	RepairAuditSubtitleMetadata,
	RepairAuditTimingFile,
	RepairAuditTimingTrack,
	RepairAuditTrack,
	RepairFolderAudit,
	SubtitleTimingReference,
} from "../types";
import {
	createRepairAuditGroupJobs,
	downloadAudioTrack,
	downloadSubtitleTrack,
	fetchRepairFolderAudit,
	orderRepairAuditSubtitles,
	rebuildRepairAuditFonts,
	analyzeRepairAuditFonts,
	fetchFontOriginals,
	type FontSavings,
	removeRepairAuditLanguages,
	trimRepairAuditTracks,
	checkRepairAuditTiming,
	syncRepairAuditSubtitles,
	checkAudioTiming,
	syncAudioTiming,
} from "../api/client";
import { describeTimeMap, IDENTITY_TIME_MAP, isIdentityTimeMap, timingPatterns, withExtraShift } from "./audit-timing";
import { buttonById, byId } from "../shared/dom";
import { errorMessage } from "../shared/errors";
import { openRepairFolderPicker, openRepairPaths } from "./repair";
import { update } from "./polling";
import { formatDurationShort } from "./job-render";

let audit: RepairFolderAudit | null = null;
let selectedPath = "";
let editingGroup: number | null = null;
let groupSubtitles: RepairAuditSubtitleMetadata[] = [];
let groupAudio: RepairAuditAudioMetadata[] = [];
let originalSubtitles: RepairAuditSubtitleMetadata[] = [];
let originalAudio = "";
/** First positions of the group's tracks in the order wanted. Metadata stays at the first position. */
let audioOrder: number[] = [];
let subtitleOrder: number[] = [];
/** First positions of the group's tracks to remove from every file. */
const removedSubtitles = new Set<number>();
const removedAudio = new Set<number>();
let queueingGroup = false;
const queuedPaths = new Set<string>();
/** Subtitle languages ticked for removal. */
const removeLanguages = new Set<string>();
let languagesOpen: boolean | null = null;

const subtitleFlags = [
	["isDefault", "Default"],
	["isForced", "Forced"],
	["isEnabled", "Enabled"],
	["isHearingImpaired", "HI"],
	["isOriginal", "Original"],
	["isCommentary", "Commentary"],
] as const;

const audioFlags = [
	["isDefault", "Default"],
	["isEnabled", "Enabled"],
	["isVisualImpaired", "VI"],
	["isOriginal", "Original"],
	["isCommentary", "Commentary"],
] as const;

function audioMetadata(track: RepairAuditTrack): RepairAuditAudioMetadata {
	return {
		title: track.title,
		language: track.language,
		isDefault: track.isDefault,
		isForced: track.isForced,
		isEnabled: track.isEnabled,
		isHearingImpaired: track.isHearingImpaired,
		isVisualImpaired: track.isVisualImpaired,
		isOriginal: track.isOriginal,
		isCommentary: track.isCommentary,
	};
}

function groupEdited(): {
	audio: boolean;
	subtitles: boolean;
	audioOrder: boolean;
	subtitleOrder: boolean;
	removed: boolean;
	removedAudio: boolean;
} {
	const kept = subtitleOrder.filter((index) => !removedSubtitles.has(index));
	const keptAudio = audioOrder.filter((index) => !removedAudio.has(index));
	const keptMetadata = (list: RepairAuditSubtitleMetadata[]) => JSON.stringify(list.filter((_, index) => !removedSubtitles.has(index)));
	const keptAudioMetadata = (list: RepairAuditAudioMetadata[]) => JSON.stringify(list.filter((_, index) => !removedAudio.has(index)));
	const inOrder = (list: number[]) => list.some((index, position) => index > (list[position + 1] ?? Infinity));
	return {
		audio: keptAudioMetadata(groupAudio) !== keptAudioMetadata(JSON.parse(originalAudio)),
		subtitles: keptMetadata(groupSubtitles) !== keptMetadata(originalSubtitles),
		audioOrder: inOrder(keptAudio),
		subtitleOrder: inOrder(kept),
		removed: removedSubtitles.size > 0,
		removedAudio: removedAudio.size > 0,
	};
}

const anyGroupEdit = (edited: ReturnType<typeof groupEdited>): boolean => Object.values(edited).some(Boolean);

function moveButtons(kind: "audio" | "subtitle", index: number, position: number, count: number, extra = ""): string {
	const button = (direction: "up" | "down", disabled: boolean) =>
		`<button class="btn btn-ghost btn-sm" type="button" data-audit-move="${direction}" data-audit-kind="${kind}" data-audit-track="${index}" title="Move ${direction}" ${disabled ? "disabled" : ""}>${direction === "up" ? "↑" : "↓"}</button>`;
	const moves = count < 2 ? "" : button("up", position === 0) + button("down", position === count - 1);
	return moves || extra ? `<div class="repair-order">${moves}${extra}</div>` : "";
}

function subtitleMetadata(track: RepairAuditTrack): RepairAuditSubtitleMetadata {
	return {
		title: track.title,
		language: track.language,
		isDefault: track.isDefault,
		isForced: track.isForced,
		isEnabled: track.isEnabled,
		isHearingImpaired: track.isHearingImpaired,
		isOriginal: track.isOriginal,
		isCommentary: track.isCommentary,
	};
}

function groupFiles(): RepairAuditFile[] {
	return audit?.files.filter((file) => file.group === editingGroup) || [];
}

const escapeHtml = (value: unknown): string =>
	String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");

function groupClass(group: number): string {
	return `repair-audit-group-${group === 0 ? 0 : ((group - 1) % 8) + 1}`;
}

function activeFlags(track: RepairAuditTrack): string[] {
	return [
		track.isDefault ? "Default" : "",
		track.isForced ? "Forced" : "",
		!track.isEnabled ? "Disabled" : "",
		track.isHearingImpaired ? "HI" : "",
		track.isVisualImpaired ? "VI" : "",
		track.isTextDescriptions ? "Descriptions" : "",
		track.isOriginal ? "Original" : "",
		track.isCommentary ? "Commentary" : "",
	].filter(Boolean);
}

function trackKind(track: RepairAuditTrack): string {
	return track.type === "audio" ? "Audio" : "Subtitle";
}

function overrunText(track: RepairAuditTrack): string {
	return `${formatDurationShort((track.overrunSeconds || 0) * 1000)} longer than the video`;
}

const TEXT_SUBTITLE_CODEC = /substation|subrip|srt|\bass\b|\bssa\b|s_text/i;

function overrunTracks(file: RepairAuditFile): RepairAuditTrack[] {
	return file.tracks.filter((track) => track.overrunSeconds);
}

/** Text subtitle tracks longer than the video, which can be ended with it. Picture subtitles cannot be cut. */
function overrunSubtitles(file: RepairAuditFile): RepairAuditTrack[] {
	return file.tracks.filter((track) => track.type === "subtitles" && track.overrunSeconds && TEXT_SUBTITLE_CODEC.test(track.codec));
}

function selectedFile(): RepairAuditFile | undefined {
	return audit?.files.find((file) => file.path === selectedPath);
}

function renderFileList(): void {
	if (!audit) return;
	byId("repair-audit-files").innerHTML = audit.files.length
		? audit.files
				.map((file) => {
					const selected = file.path === selectedPath ? " is-selected" : "";
					const more = file.differences.length > 1 ? ` (+${file.differences.length - 1} more)` : "";
					const summary = file.group === 0 ? "Matches majority layout" : file.differences[0] ? file.differences[0] + more : "Different track layout";
					const overruns = overrunTracks(file);
					const overrunBadge = overruns.length
						? `<span class="repair-audit-overrun-badge" title="${escapeHtml(overruns.map((track) => `${trackKind(track)} #${track.id} is ${overrunText(track)}`).join("\n"))}">Too long</span>`
						: "";
					return `<button class="repair-audit-file${selected}" type="button" data-audit-select="${escapeHtml(file.path)}">
						<span class="repair-audit-group-badge ${groupClass(file.group)}">${escapeHtml(file.groupLabel)}</span>
						<span class="repair-audit-file-text">
							<strong title="${escapeHtml(file.path)}">${escapeHtml(file.filename)}</strong>
							<small>${escapeHtml(summary)}</small>
						</span>
						${overrunBadge}<span class="repair-audit-track-total">${file.tracks.length}</span>
					</button>`;
				})
				.join("")
		: '<div class="repair-empty">No MKV files were found directly inside this folder.</div>';
}

function renderTrack(track: RepairAuditTrack): string {
	const flags = activeFlags(track);
	return `<div class="repair-audit-track">
		<div class="repair-audit-track-main">
			<span class="sub-track-id">${trackKind(track)} #${track.id}</span>
			<strong>${escapeHtml(track.title || "Untitled")}</strong>
			<button class="btn btn-ghost btn-sm repair-audit-track-download" type="button" data-audit-download="${track.id}" title="Save this ${track.type === "audio" ? "audio" : "subtitle"} track as a file">Download</button>
		</div>
		<div class="repair-audit-track-meta">
			<span>${escapeHtml(track.language)}</span>
			<span>${escapeHtml(track.codec)}</span>
			${track.type === "subtitles" ? `<span>${track.compression}</span>` : ""}
			${flags.map((flag) => `<span>${escapeHtml(flag)}</span>`).join("")}
			${track.overrunSeconds ? `<span class="repair-audit-overrun">${escapeHtml(overrunText(track))}</span>` : ""}
		</div>
	</div>`;
}

function renderDetails(): void {
	if (editingGroup !== null) {
		renderGroupEditor();
		return;
	}
	const file = selectedFile();
	if (!file) {
		byId("repair-audit-details").innerHTML = '<div class="repair-empty">Select a file to inspect its tracks.</div>';
		buttonById("repair-audit-open-btn").disabled = true;
		return;
	}
	const differences =
		file.group === 0
			? '<div class="repair-audit-match">This file matches the majority audio/subtitle layout.</div>'
			: `<div class="repair-audit-differences"><strong>Different from group A</strong><ul>${file.differences.map((difference) => `<li>${escapeHtml(difference)}</li>`).join("")}</ul></div>`;
	const overruns = overrunTracks(file);
	const overrunWarning = overruns.length
		? `<div class="repair-audit-differences"><strong>Longer than the video</strong><ul>${overruns
				.map((track) => `<li>${trackKind(track)} #${track.id} ${escapeHtml(track.title || track.language)} is ${escapeHtml(overrunText(track))}</li>`)
				.join("")}</ul></div>`
		: "";
	byId("repair-audit-details").innerHTML = `<div class="repair-audit-detail-head">
		<div><span class="repair-audit-group-badge ${groupClass(file.group)}">${escapeHtml(file.groupLabel)}</span><strong>${escapeHtml(file.filename)}</strong></div>
		<small>${file.tracks.filter((track) => track.type === "audio").length} audio, ${file.tracks.filter((track) => track.type === "subtitles").length} subtitles</small>
	</div>${differences}${overrunWarning}<div class="repair-audit-tracks">${file.tracks.map(renderTrack).join("") || '<div class="repair-empty">No audio or subtitle tracks.</div>'}</div>`;
	buttonById("repair-audit-open-btn").disabled = false;
	buttonById("repair-audit-open-btn").textContent = file.sourcePath ? "Repair with original source" : "Open repair editor";
}

function languageField(kind: "audio" | "subtitle", index: number, language: string): string {
	return `<label>Language<input class="repair-input" data-audit-kind="${kind}" data-audit-track="${index}" data-audit-field="language" value="${escapeHtml(language)}" maxlength="35" data-language-picker="single" data-language-codes="tag"></label>`;
}

function renderGroupEditor(): void {
	const files = groupFiles();
	const representative = files[0];
	if (!representative) return;
	const tracks = representative.tracks.filter((track) => track.type === "subtitles");
	const audioTracks = representative.tracks.filter((track) => track.type === "audio");
	const moved = (index: number, position: number) => (index === position ? "" : `<span class="repair-audit-moved">was ${index + 1}</span>`);
	const audioRows = audioOrder
		.map((index, position) => [groupAudio[index]!, index, position] as const)
		.map(([track, index, position]) => {
			const removed = removedAudio.has(index);
			const toggle = `<button class="btn btn-ghost btn-sm${removed ? "" : " repair-remove-track"}" type="button" data-audit-remove-audio="${index}" title="${removed ? "Keep this audio track" : "Remove this audio track from every file in the group"}">${removed ? "Keep" : "Remove"}</button>`;
			const head = `<div class="repair-track-head"><span class="sub-track-id">Audio ${position + 1}</span><span class="repair-codec">${escapeHtml(audioTracks[index]?.codec)}</span>${moved(index, position)}${moveButtons("audio", index, position, audioOrder.length, toggle)}</div>`;
			if (removed)
				return `<div class="repair-track is-removed">${head}<div class="repair-audit-removed-note"><span>${escapeHtml(track.title || "Untitled")}</span> ${escapeHtml(track.language)} is removed from every file</div></div>`;
			return `<div class="repair-track">
			${head}
			<div class="repair-track-fields repair-audit-metadata-fields">
				<label>Track name<input class="repair-input" data-audit-kind="audio" data-audit-track="${index}" data-audit-field="title" value="${escapeHtml(track.title)}" maxlength="512"></label>
				${languageField("audio", index, track.language)}
			</div>
			<div class="repair-flags">${audioFlags.map(([field, label]) => `<label class="repair-flag"${field === "isVisualImpaired" ? ' title="For visually impaired viewers, such as an audio description"' : ""}><input type="checkbox" data-audit-kind="audio" data-audit-track="${index}" data-audit-field="${field}" ${track[field] ? "checked" : ""}> ${label}</label>`).join("")}</div>
		</div>`;
		})
		.join("");
	const subtitleRows = subtitleOrder
		.map((index, position) => [groupSubtitles[index]!, index, position] as const)
		.map(([track, index, position]) => {
			const removed = removedSubtitles.has(index);
			const toggle = `<button class="btn btn-ghost btn-sm${removed ? "" : " repair-remove-track"}" type="button" data-audit-remove-subtitle="${index}" title="${removed ? "Keep this subtitle track" : "Remove this subtitle track from every file in the group"}">${removed ? "Keep" : "Remove"}</button>`;
			const head = `<div class="repair-track-head"><span class="sub-track-id">Subtitle ${position + 1}</span><span class="repair-codec">${escapeHtml(tracks[index]?.codec)}</span>${moved(index, position)}${moveButtons("subtitle", index, position, subtitleOrder.length, toggle)}</div>`;
			if (removed)
				return `<div class="repair-track is-removed">${head}<div class="repair-audit-removed-note"><span>${escapeHtml(track.title || "Untitled")}</span> ${escapeHtml(track.language)} is removed from every file</div></div>`;
			return `<div class="repair-track">
			${head}
			<div class="repair-track-fields repair-audit-metadata-fields">
				<label>Subtitle name<input class="repair-input" data-audit-kind="subtitle" data-audit-track="${index}" data-audit-field="title" value="${escapeHtml(track.title)}" maxlength="512"></label>
				${languageField("subtitle", index, track.language)}
			</div>
			<div class="repair-flags">${subtitleFlags.map(([field, label]) => `<label class="repair-flag"><input type="checkbox" data-audit-kind="subtitle" data-audit-track="${index}" data-audit-field="${field}" ${track[field] ? "checked" : ""}> ${label}</label>`).join("")}</div>
		</div>`;
		})
		.join("");
	byId("repair-audit-details").innerHTML = `<div class="repair-audit-detail-head">
		<div><span class="repair-audit-group-badge ${groupClass(representative.group)}">${escapeHtml(representative.groupLabel)}</span><strong>Edit group ${escapeHtml(representative.groupLabel)}</strong></div>
		<small>Changes apply to all ${files.length} file${files.length === 1 ? "" : "s"} in this group.</small>
	</div>
	<fieldset class="repair-audit-group-fields" ${queueingGroup ? "disabled" : ""}>
		${audioRows ? `<div class="repair-audit-section-title">Audio</div><div class="repair-audit-tracks">${audioRows}</div>` : ""}
		${subtitleRows ? `<div class="repair-audit-section-title">Subtitles</div><div class="repair-audit-tracks">${subtitleRows}</div>` : ""}
		<label class="repair-audit-save-mode">Save changes to
			<select class="select-input" id="repair-audit-group-save-mode">
				<option value="existing" selected>Existing MKV files</option>
				<option value="copies">New .repaired.mkv copies</option>
			</select>
		</label>
		<p class="repair-subtitle">Existing files are updated after verification. Use the arrows to reorder tracks. Removed tracks are dropped from every file in the group. Compression is preserved.</p>
		<div class="repair-audit-group-actions"><button class="btn btn-ghost" type="button" data-audit-cancel-group>Cancel</button><button class="btn btn-primary" id="repair-audit-group-queue" type="button" data-audit-queue-group ${anyGroupEdit(groupEdited()) ? "" : "disabled"}>Queue changes for ${files.length} file${files.length === 1 ? "" : "s"}</button></div>
	</fieldset>`;
	buttonById("repair-audit-open-btn").disabled = true;
}

function renderAudit(): void {
	if (!audit) return;
	const outliers = audit.files.filter((file) => file.group > 0).length;
	const tooLong = audit.files.filter((file) => overrunTracks(file).length).length;
	byId("repair-audit-summary").innerHTML = `<span>${audit.files.length} MKV file${audit.files.length === 1 ? "" : "s"}</span>
		<span>${audit.groups.length} layout group${audit.groups.length === 1 ? "" : "s"}</span>
		<span class="${outliers ? "has-outliers" : "all-matching"}">${outliers ? `${outliers} outlier${outliers === 1 ? "" : "s"}` : "All files match"}</span>
		${tooLong ? `<span class="has-outliers">${tooLong} file${tooLong === 1 ? " has a track" : "s have tracks"} longer than the video</span>` : ""}`;
	byId("repair-audit-groups").innerHTML = audit.groups
		.map((group) => {
			const files = audit!.files.filter((file) => file.group === group.group);
			const canEdit = !!files[0]?.tracks.length && !files.some((file) => queuedPaths.has(file.path));
			return `<span class="repair-audit-group-summary"><span class="repair-audit-group-badge ${groupClass(group.group)}">${escapeHtml(group.label)}</span>${group.count} file${group.count === 1 ? "" : "s"}${group.group === 0 ? " (majority)" : ""}<button class="btn btn-ghost btn-sm" type="button" data-audit-edit-group="${group.group}" ${canEdit ? "" : "disabled"}>Edit group</button></span>`;
		})
		.join("");
	renderOverruns();
	renderTiming();
	renderAudioTiming();
	renderLanguages();
	renderFonts();
	renderFileList();
	renderDetails();
}

let fontsOpen = false;
let cutFonts = false;
let originals: { count: number; bytes: number } | null = null;
let savings: FontSavings | null = null;
let savingsError = "";
let analyzing: AbortController | null = null;
let analyzedFiles = 0;

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

/** Rebuilding the fonts of every audited file, and the full copies kept of fonts cut down. */
function renderFonts(): void {
	const container = byId("repair-audit-fonts");
	const files = audit?.files.filter((file) => !queuedPaths.has(file.path)) ?? [];
	if (!audit?.files.length) {
		container.innerHTML = "";
		return;
	}
	const previous = container.querySelector("details");
	if (previous) fontsOpen = previous.open;
	const stored = originals?.count
		? `Full copies of ${originals.count} cut font${originals.count === 1 ? "" : "s"}: ${megabytes(originals.bytes)}`
		: "No full copies of cut fonts are stored";
	const busy = queueingGroup || !!analyzing;
	container.innerHTML = `<details class="settings-subsection repair-audit-fonts"${fontsOpen ? " open" : ""}>
		<summary>Fonts <span class="hdr-note">Rebuild the font group faces, or cut fonts down</span></summary>
		<div class="settings-subsection-body">
			<p class="repair-audit-fonts-note">Gives the dialogue font real bold and italic faces where lines use them. Tracks are not changed, and a file whose fonts already fit is left alone.</p>
			<label class="repair-audit-fonts-cut"><input type="checkbox" data-audit-cut-fonts ${cutFonts ? "checked" : ""} ${busy ? "disabled" : ""}> Cut every font to the characters the subtitles use</label>
			<p class="repair-audit-fonts-note">Fonts that came with the release are cut too. Rabbit keeps one full copy of each, shared by every file that uses it, and restores characters from it when later changes in Rabbit need them. Fonts whose licence does not allow cutting stay whole. Left off, fonts cut earlier are made whole again.</p>
			<div class="repair-audit-language-actions">
				<span class="repair-audit-fonts-stored">${savingsSummary()}</span>
				<button class="btn btn-ghost btn-sm" type="button" data-audit-analyze-fonts ${files.length && !queueingGroup ? "" : "disabled"}>${analyzing ? "Cancel" : savings ? "Analyze again" : "Analyze savings"}</button>
			</div>
			<div class="repair-audit-language-actions">
				<label class="repair-audit-save-mode">Save changes to
					<select class="select-input" id="repair-audit-fonts-save-mode" ${busy ? "disabled" : ""}>
						<option value="existing" selected>Existing MKV files</option>
						<option value="copies">New .repaired.mkv copies</option>
					</select>
				</label>
				<button class="btn btn-primary btn-sm" type="button" data-audit-rebuild-fonts ${files.length && !busy ? "" : "disabled"}>
					Rebuild fonts in ${files.length} file${files.length === 1 ? "" : "s"}
				</button>
			</div>
			<div class="repair-audit-language-actions">
				<span class="repair-audit-fonts-stored">${escapeHtml(stored)}</span>
				<button class="btn btn-ghost btn-sm" type="button" data-audit-clear-originals title="Files keep their cut fonts and play the same, but characters can no longer be restored to them" ${originals?.count && !busy ? "" : "disabled"}>Clear</button>
			</div>
		</div>
	</details>`;
}

/** The result of the last analysis, or what it is doing. */
function savingsSummary(): string {
	if (analyzing)
		return `Working out the savings, ${analyzedFiles} of ${savings?.files ?? 0} files done. Fonts are cut in a scratch folder, so no file changes.`;
	if (savingsError) return escapeHtml(savingsError);
	if (!savings) return "See what a rebuild would do to the size of the fonts before queueing it.";
	if (!savings.analyzed) return "None of the files could be read.";
	const of = savings.analyzed < savings.files ? ` (${savings.analyzed} of ${savings.files} files could be read)` : "";
	const change = (after: number) => {
		const diff = savings!.now - after;
		if (Math.abs(diff) < 100 * 1024) return `${megabytes(after)}, about the same`;
		return `${megabytes(after)}, ${diff > 0 ? `${megabytes(diff)} smaller` : `${megabytes(-diff)} larger`}`;
	};
	const keptBytes = Object.values(savings.originals).reduce((n, bytes) => n + bytes, 0);
	const kept = keptBytes ? ` Rabbit would keep ${megabytes(keptBytes)} of full copies.` : "";
	return escapeHtml(`Fonts now: ${megabytes(savings.now)}${of}. Rebuilt whole: ${change(savings.whole)}. Cut: ${change(savings.cut)}.${kept}`);
}

async function analyzeFonts(): Promise<void> {
	if (analyzing) {
		analyzing.abort();
		return;
	}
	if (!audit) return;
	const currentAudit = audit;
	const controller = new AbortController();
	const paths = audit.files.filter((file) => !queuedPaths.has(file.path)).map((file) => file.path);
	const total: FontSavings = { files: paths.length, analyzed: 0, now: 0, whole: 0, cut: 0, originals: {} };
	analyzing = controller;
	analyzedFiles = 0;
	savings = total;
	savingsError = "";
	renderFonts();
	try {
		for (let offset = 0; offset < paths.length; offset += 4) {
			const batch = await analyzeRepairAuditFonts(paths.slice(offset, offset + 4), controller.signal);
			if (audit !== currentAudit) return;
			total.analyzed += batch.analyzed;
			total.now += batch.now;
			total.whole += batch.whole;
			total.cut += batch.cut;
			Object.assign(total.originals, batch.originals);
			analyzedFiles = Math.min(paths.length, offset + 4);
			renderFonts();
		}
	} catch (error) {
		if (audit === currentAudit) {
			savings = null;
			if (!controller.signal.aborted) savingsError = errorMessage(error);
		}
	} finally {
		if (analyzing === controller) analyzing = null;
		if (audit === currentAudit) renderFonts();
	}
}

async function loadOriginals(clear = false): Promise<void> {
	try {
		originals = await fetchFontOriginals(clear);
	} catch {
		originals = null;
	}
	renderFonts();
}

export function handleRepairAuditFontsChange(event: Event): void {
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	if (input?.dataset.auditCutFonts === undefined) return;
	cutFonts = input.checked;
}

export function handleRepairAuditFontsClick(event: MouseEvent): void {
	if (queueingGroup || !audit) return;
	const target = event.target instanceof Element ? event.target : null;
	if (target?.closest("[data-audit-analyze-fonts]")) void analyzeFonts();
	if (analyzing) return;
	if (target?.closest("[data-audit-rebuild-fonts]")) void queueFontRebuild();
	if (target?.closest("[data-audit-clear-originals]")) {
		if (
			confirm(
				"Delete the stored full copies of cut fonts?\n\nFiles keep their cut fonts and play the same, but characters later edits need can no longer be restored to them.",
			)
		)
			void loadOriginals(true);
	}
}

async function queueFontRebuild(): Promise<void> {
	if (!audit || queueingGroup) return;
	const currentAudit = audit;
	const files = audit.files.filter((file) => !queuedPaths.has(file.path));
	if (!files.length) return;
	const replaceTarget = (byId("repair-audit-fonts-save-mode") as HTMLSelectElement).value === "existing";
	const where = replaceTarget ? "Files that change are rewritten in place." : "New .repaired.mkv copies are written next to the files that change.";
	const cut = cutFonts ? " and cut every font to the characters its subtitles use" : "";
	if (!confirm(`Rebuild the fonts of ${files.length} file${files.length === 1 ? "" : "s"}${cut}?\n\nNo track changes. ${where}`)) return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderFonts();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} file${files.length === 1 ? "" : "s"}...`;
	try {
		const result = await rebuildRepairAuditFonts({ paths: files.map((file) => file.path), subset: cutFonts, replaceTarget });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			savings = null;
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} font rebuild${result.jobIds.length === 1 ? "" : "s"}. Follow their progress in the job list.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
		void loadOriginals();
	}
}

/** Which kinds of tracks longer than the video get ended with it, and where the result goes. */
let trimSubtitlesChosen = true;
let trimAudioChosen = true;
let trimReplaceTarget = true;

function overrunAudio(file: RepairAuditFile): RepairAuditTrack[] {
	return file.tracks.filter((track) => track.type === "audio" && track.overrunSeconds);
}

/** The tracks of a file the trim would end, by the kinds chosen. */
function chosenOverruns(file: RepairAuditFile): RepairAuditTrack[] {
	return [...(trimAudioChosen ? overrunAudio(file) : []), ...(trimSubtitlesChosen ? overrunSubtitles(file) : [])];
}

const countText = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Ending audio and subtitles that last longer than the video with it, in every file that has them. */
function renderOverruns(): void {
	const container = byId("repair-audit-overruns");
	const files = audit?.files.filter((file) => overrunSubtitles(file).length || overrunAudio(file).length) ?? [];
	if (!files.length) {
		container.innerHTML = "";
		return;
	}
	const pending = files.filter((file) => !queuedPaths.has(file.path));
	const audioTracks = pending.reduce((sum, file) => sum + overrunAudio(file).length, 0);
	const subtitleTracks = pending.reduce((sum, file) => sum + overrunSubtitles(file).length, 0);
	const chosenFiles = pending.filter((file) => chosenOverruns(file).length);
	const chosenTracks = chosenFiles.reduce((sum, file) => sum + chosenOverruns(file).length, 0);
	const kind = (field: "audio" | "subtitles", label: string, count: number, checked: boolean) =>
		count
			? `<label class="repair-audit-fonts-cut"><input type="checkbox" data-audit-trim-kind="${field}" ${checked ? "checked" : ""} ${queueingGroup ? "disabled" : ""}> ${label} <span class="hdr-note">${countText(count, "track")}</span></label>`
			: "";
	const button = !pending.length
		? "Changes are queued"
		: chosenTracks
			? `End ${countText(chosenTracks, "track")} in ${countText(chosenFiles.length, "file")} with the video`
			: "Choose audio or subtitles";
	container.innerHTML = `<details class="settings-subsection repair-audit-overruns" open>
		<summary>Tracks longer than the video <span class="hdr-note">${countText(files.length, "file")}</span></summary>
		<div class="settings-subsection-body">
			<p class="repair-audit-fonts-note">Audio is cut where the video ends without being encoded again. Subtitle lines that start after the video ends are removed and lines still showing when it ends are cut short. Everything else stays as it is.</p>
			${kind("audio", "Audio", audioTracks, trimAudioChosen)}
			${kind("subtitles", "Text subtitles", subtitleTracks, trimSubtitlesChosen)}
			<div class="repair-audit-language-actions">
				<label class="repair-audit-save-mode">Save changes to
					<select class="select-input" id="repair-audit-overruns-save-mode" ${queueingGroup ? "disabled" : ""}>
						<option value="existing" ${trimReplaceTarget ? "selected" : ""}>Existing MKV files</option>
						<option value="copies" ${trimReplaceTarget ? "" : "selected"}>New .repaired.mkv copies</option>
					</select>
				</label>
				<button class="btn btn-primary btn-sm" type="button" data-audit-trim-tracks ${chosenTracks && !queueingGroup ? "" : "disabled"}>${button}</button>
			</div>
		</div>
	</details>`;
}

export function handleRepairAuditOverrunsClick(event: MouseEvent): void {
	if (queueingGroup || !audit) return;
	const target = event.target instanceof Element ? event.target : null;
	if (target?.closest("[data-audit-trim-tracks]")) void queueTrackTrim();
}

export function handleRepairAuditOverrunsChange(event: Event): void {
	const target = event.target;
	if (target instanceof HTMLSelectElement && target.id === "repair-audit-overruns-save-mode") {
		trimReplaceTarget = target.value === "existing";
		return;
	}
	if (!(target instanceof HTMLInputElement) || !target.dataset.auditTrimKind) return;
	if (target.dataset.auditTrimKind === "audio") trimAudioChosen = target.checked;
	else trimSubtitlesChosen = target.checked;
	renderOverruns();
}

async function queueTrackTrim(): Promise<void> {
	if (!audit || queueingGroup) return;
	const currentAudit = audit;
	const files = audit.files.filter((file) => chosenOverruns(file).length && !queuedPaths.has(file.path));
	if (!files.length) return;
	const replaceTarget = trimReplaceTarget;
	const audio = trimAudioChosen && files.some((file) => overrunAudio(file).length);
	const subtitles = trimSubtitlesChosen && files.some((file) => overrunSubtitles(file).length);
	const what = audio && subtitles ? "audio and subtitles" : audio ? "audio" : "subtitles";
	const where = replaceTarget ? "The files are rewritten in place." : "New .repaired.mkv copies are written next to them.";
	const how = [
		audio ? "Audio after the end is dropped." : "",
		subtitles ? "Subtitle lines after the end are removed and lines running past it are cut short." : "",
	].filter(Boolean);
	if (!confirm(`End the ${what} of ${countText(files.length, "file")} with the video?\n\n${how.join(" ")} ${where}`)) return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderOverruns();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${countText(files.length, "file")}...`;
	try {
		const result = await trimRepairAuditTracks({ paths: files.map((file) => file.path), replaceTarget, audio, subtitles });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			byId("repair-audit-status").textContent =
				`Queued ${countText(result.jobIds.length, "repair")} ending ${what} with the video. Follow their progress in the job list. Audit again after completion to see the updated tracks.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
	}
}

/** Timing results by file path, once a check ran. */
let timing: Map<string, RepairAuditTimingFile> | null = null;
let timingRun: AbortController | null = null;
let timingChecked = 0;
let timingTotal = 0;
let timingError = "";
let timingOpen = false;
/** Tracks ticked to move, as `path\nid`. */
const timingChosen = new Set<string>();
/** Extra shift the user typed per track, in milliseconds. */
const timingExtra = new Map<string, number>();
/** What dialogue is measured against: "audio", "track" for the first dialogue track, or "track:<language>". Kept across audits. */
let timingReferenceChoice = "audio";
/** The reference the shown results were measured against. */
let timingMeasuredWith: SubtitleTimingReference = { kind: "audio" };

function timingReference(choice = timingReferenceChoice): SubtitleTimingReference {
	if (choice === "audio") return { kind: "audio" };
	const language = choice.startsWith("track:") ? choice.slice("track:".length) : "";
	return language ? { kind: "track", language } : { kind: "track" };
}

/** Languages of the text subtitles in the audit, the most common first. */
function timingReferenceLanguages(): string[] {
	const counts = new Map<string, number>();
	for (const file of audit?.files ?? []) {
		const seen = new Set(
			file.tracks.filter((track) => track.type === "subtitles" && TEXT_SUBTITLE_CODEC.test(track.codec) && track.language).map((track) => track.language),
		);
		for (const language of seen) counts.set(language, (counts.get(language) ?? 0) + 1);
	}
	return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([language]) => language);
}

function timingReferenceSelect(disabled: boolean): string {
	const languages = timingReferenceLanguages();
	if (timingReferenceChoice.startsWith("track:") && !languages.includes(timingReferenceChoice.slice("track:".length))) timingReferenceChoice = "track";
	const options = [
		["audio", "Speech in the audio"],
		["track", "First dialogue track"],
		...languages.map((language) => [`track:${language}`, `First ${languageName(language)} track`]),
	];
	return `<label class="repair-audit-save-mode" title="A reference track is taken as correct, and the other dialogue tracks are lined up with its lines. Files without such a track are measured against the audio.">Measure against
		<select class="select-input" id="repair-audit-timing-reference" ${disabled ? "disabled" : ""}>
			${options.map(([value, label]) => `<option value="${escapeHtml(value!)}" ${value === timingReferenceChoice ? "selected" : ""}>${escapeHtml(label!)}</option>`).join("")}
		</select>
	</label>`;
}

const timingKey = (path: string, id: number) => `${path}\n${id}`;

function resetTiming(): void {
	timingRun?.abort();
	timingRun = null;
	timing = null;
	timingChecked = 0;
	timingTotal = 0;
	timingError = "";
	timingOpen = false;
	timingChosen.clear();
	timingExtra.clear();
	byId("repair-audit-timing").innerHTML = "";
}

/** Tracks worth showing: everything that is not plainly in sync. */
function timingRows(): Array<{ file: RepairAuditFile; result: RepairAuditTimingFile; track: RepairAuditTimingTrack }> {
	if (!timing || !audit) return [];
	return audit.files.flatMap((file) => {
		const result = timing!.get(file.path);
		if (!result || queuedPaths.has(file.path)) return [];
		return result.tracks.filter((track) => track.status !== "synced").map((track) => ({ file, result, track }));
	});
}

/** The map a ticked track is moved by: what the check found when it is off, plus any extra shift. */
function chosenMap(path: string, track: RepairAuditTimingTrack): RepairAuditTimingTrack["map"] | null {
	const key = timingKey(path, track.id);
	if (!timingChosen.has(key)) return null;
	const base = track.status === "off" && track.map ? track.map : IDENTITY_TIME_MAP;
	const map = withExtraShift(base, timingExtra.get(key) ?? 0);
	return isIdentityTimeMap(map) ? null : map;
}

function chosenTimingFiles(): Array<{ path: string; tracks: Array<{ trackId: number; map: NonNullable<RepairAuditTimingTrack["map"]> }> }> {
	const byPath = new Map<string, Array<{ trackId: number; map: NonNullable<RepairAuditTimingTrack["map"]> }>>();
	for (const { file, track } of timingRows()) {
		const map = chosenMap(file.path, track);
		if (!map) continue;
		byPath.set(file.path, [...(byPath.get(file.path) ?? []), { trackId: track.id, map }]);
	}
	return [...byPath].map(([path, tracks]) => ({ path, tracks }));
}

function timingQueueLabel(): string {
	const files = chosenTimingFiles();
	const tracks = files.reduce((sum, file) => sum + file.tracks.length, 0);
	return tracks ? `Move ${tracks} track${tracks === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}` : "Tick tracks to move";
}

const percent = (value: number | undefined) => (value === undefined ? "?" : `${Math.round(value * 100)}%`);

function timingRow(file: RepairAuditFile, track: RepairAuditTimingTrack, all: RepairAuditTimingTrack[]): string {
	const key = timingKey(file.path, track.id);
	const partner = track.follows !== undefined ? all.find((other) => other.id === track.follows) : undefined;
	const name = `${track.language}${track.title ? ` ${track.title}` : ""}`;
	let change = "";
	if (track.status === "off" && track.map) change = `Move ${describeTimeMap(track.map)}`;
	else if (track.status === "unsure" && track.map) change = `Maybe ${describeTimeMap(track.map)}`;
	else change = track.status === "unsure" ? "Unsure" : "Not checked";
	const fit = track.fitBefore !== undefined && track.fitAfter !== undefined && !partner ? `fit ${percent(track.fitBefore)} -> ${percent(track.fitAfter)}` : "";
	const notes = [partner ? `Moves with ${partner.language}${partner.title ? ` ${partner.title}` : ""}` : "", track.note ?? ""].filter(Boolean).join(". ");
	const extra = (timingExtra.get(key) ?? 0) / 1000;
	return `<div class="repair-audit-timing-row is-${track.status}">
		<label class="repair-audit-timing-pick">
			<input type="checkbox" data-audit-timing-track="${escapeHtml(key)}" ${timingChosen.has(key) ? "checked" : ""} ${queueingGroup ? "disabled" : ""}>
			<strong title="${escapeHtml(file.filename)}">${escapeHtml(shortFileName(file.filename))}</strong>
			<span>${escapeHtml(name)}</span>
		</label>
		<span class="repair-audit-timing-change">${escapeHtml(change)}</span>
		${fit ? `<span class="repair-audit-language-count">${escapeHtml(fit)}</span>` : ""}
		<label class="repair-audit-timing-extra" title="Moves the track this much more. Negative shows lines earlier.">Extra
			<input class="num-input" type="number" step="0.05" value="${extra || 0}" data-audit-timing-extra="${escapeHtml(key)}" ${queueingGroup ? "disabled" : ""}> s
		</label>
		${notes ? `<small>${escapeHtml(notes)}</small>` : ""}
	</div>`;
}

function timingStatusText(): string {
	if (timingRun) {
		const slow = timingMeasuredWith.kind === "audio" ? " The audio is read for speech, so this takes a while." : "";
		return `Checking ${timingChecked} of ${timingTotal} files.${slow} No file changes.`;
	}
	if (timingError) return timingError;
	if (!timing) return "Nothing changes until you queue a fix.";
	const results = [...timing.values()];
	const failed = results.filter((file) => file.error).length;
	const tracks = results.flatMap((file) => file.tracks.filter((track) => !track.isReference));
	const measured = tracks.length;
	const synced = tracks.filter((track) => track.status === "synced").length;
	const failedText = failed ? ` ${failed} file${failed === 1 ? "" : "s"} could not be checked.` : "";
	return `${synced} of ${measured} text track${measured === 1 ? "" : "s"} in sync.${failedText}`;
}

/** Checking that subtitles follow the speech in the audio, and moving the ones that do not. */
function renderTiming(): void {
	const container = byId("repair-audit-timing");
	const files = audit?.files.filter((file) => !queuedPaths.has(file.path)) ?? [];
	if (!audit?.files.length) {
		container.innerHTML = "";
		return;
	}
	const previous = container.querySelector("details");
	if (previous) timingOpen = previous.open;
	const rows = timingRows();
	const off = rows.filter((row) => row.track.status === "off").length;
	const failed = audit.files.filter((file) => timing?.get(file.path)?.error && !queuedPaths.has(file.path));
	const fellBack = audit.files.filter((file) => timing?.get(file.path)?.referenceNote && !queuedPaths.has(file.path));
	const patterns = timingPatterns(rows.map((row) => row.track));
	const note = !timing ? "Check whether subtitles follow the audio" : off ? `${off} track${off === 1 ? "" : "s"} off` : "No track needs moving";
	const busy = queueingGroup || !!timingRun;
	const resultsByFile = new Map(rows.map((row) => [row.file.path, row.result.tracks]));
	container.innerHTML = `<details class="settings-subsection repair-audit-timing"${timingOpen || (timing && rows.length) ? " open" : ""}>
		<summary>Subtitle timing <span class="hdr-note">${escapeHtml(note)}</span></summary>
		<div class="settings-subsection-body">
			<p class="repair-audit-fonts-note">Dialogue tracks are compared with the speech in the audio, or with a reference track you know is in sync, which is quicker and more exact. Signs, songs and forced tracks show with on-screen text, not speech, so they are not measured. They move with the dialogue track of the same language. A track is only offered a fix when the moved track clearly fits better. Picture subtitles are not checked.</p>
			<div class="repair-audit-language-actions">
				<span class="repair-audit-fonts-stored">${escapeHtml(timingStatusText())}</span>
				${timingReferenceSelect(busy)}
				<button class="btn btn-ghost btn-sm" type="button" data-audit-check-timing ${files.length && !queueingGroup ? "" : "disabled"}>${timingRun ? "Cancel" : timing ? "Check again" : "Check timing"}</button>
			</div>
			${patterns.length ? `<p class="repair-audit-fonts-note">The same change in several files: ${patterns.map((p) => `${escapeHtml(p.label)} in ${p.count} files`).join(", ")}.</p>` : ""}
			${
				rows.length
					? `<div class="repair-audit-timing-list">${rows.map(({ file, track }) => timingRow(file, track, resultsByFile.get(file.path) ?? [])).join("")}</div>`
					: ""
			}
			${fellBack.length ? `<p class="repair-audit-fonts-note">${fellBack.map((file) => `${escapeHtml(shortFileName(file.filename))}: ${escapeHtml(timing!.get(file.path)!.referenceNote!)}`).join("<br>")}</p>` : ""}
			${failed.length ? `<p class="repair-audit-fonts-note">${failed.map((file) => `${escapeHtml(shortFileName(file.filename))}: ${escapeHtml(timing!.get(file.path)!.error!)}`).join("<br>")}</p>` : ""}
			${
				rows.length
					? `<div class="repair-audit-language-actions">
				<button class="btn btn-ghost btn-sm" type="button" data-audit-timing-select-off ${off && !busy ? "" : "disabled"}>Select tracks that are off</button>
				<button class="btn btn-ghost btn-sm" type="button" data-audit-timing-clear ${timingChosen.size && !busy ? "" : "disabled"}>Clear</button>
				<label class="repair-audit-save-mode">Save changes to
					<select class="select-input" id="repair-audit-timing-save-mode" ${busy ? "disabled" : ""}>
						<option value="existing" selected>Existing MKV files</option>
						<option value="copies">New .repaired.mkv copies</option>
					</select>
				</label>
				<button class="btn btn-primary btn-sm" type="button" data-audit-sync-subtitles ${chosenTimingFiles().length && !busy ? "" : "disabled"}>${timingQueueLabel()}</button>
			</div>`
					: ""
			}
		</div>
	</details>`;
}

async function checkTiming(): Promise<void> {
	if (timingRun) {
		timingRun.abort();
		return;
	}
	if (!audit) return;
	const currentAudit = audit;
	const controller = new AbortController();
	const paths = audit.files.filter((file) => !queuedPaths.has(file.path)).map((file) => file.path);
	const results = new Map<string, RepairAuditTimingFile>();
	const reference = timingReference();
	timingRun = controller;
	timingMeasuredWith = reference;
	timingChecked = 0;
	timingTotal = paths.length;
	timingError = "";
	timingOpen = true;
	timing = null;
	timingChosen.clear();
	timingExtra.clear();
	renderTiming();
	try {
		for (let offset = 0; offset < paths.length; offset += 4) {
			const batch = await checkRepairAuditTiming(paths.slice(offset, offset + 4), reference, controller.signal);
			if (audit !== currentAudit) return;
			for (const file of batch.files) results.set(file.path, file);
			timingChecked = Math.min(paths.length, offset + 4);
			renderTiming();
		}
		timing = results;
		for (const [path, file] of results) for (const track of file.tracks) if (track.status === "off") timingChosen.add(timingKey(path, track.id));
	} catch (error) {
		if (audit === currentAudit && !controller.signal.aborted) timingError = errorMessage(error);
	} finally {
		if (timingRun === controller) timingRun = null;
		if (audit === currentAudit) renderTiming();
	}
}

export function handleRepairAuditTimingClick(event: MouseEvent): void {
	if (queueingGroup || !audit) return;
	const target = event.target instanceof Element ? event.target : null;
	if (target?.closest("[data-audit-check-timing]")) {
		void checkTiming();
		return;
	}
	if (timingRun) return;
	if (target?.closest("[data-audit-timing-select-off]")) {
		for (const { file, track } of timingRows()) if (track.status === "off") timingChosen.add(timingKey(file.path, track.id));
		renderTiming();
	}
	if (target?.closest("[data-audit-timing-clear]")) {
		timingChosen.clear();
		renderTiming();
	}
	if (target?.closest("[data-audit-sync-subtitles]")) void queueSubtitleSync();
}

/** Keeps the queue button in step without redrawing, so typing in a field keeps its focus. */
function refreshTimingActions(): void {
	const button = byId("repair-audit-timing").querySelector<HTMLButtonElement>("[data-audit-sync-subtitles]");
	if (button) {
		button.textContent = timingQueueLabel();
		button.disabled = !chosenTimingFiles().length || queueingGroup || !!timingRun;
	}
	const clear = byId("repair-audit-timing").querySelector<HTMLButtonElement>("[data-audit-timing-clear]");
	if (clear) clear.disabled = !timingChosen.size || queueingGroup || !!timingRun;
}

export function handleRepairAuditTimingChange(event: Event): void {
	if (event.target instanceof HTMLSelectElement && event.target.id === "repair-audit-timing-reference") {
		timingReferenceChoice = event.target.value;
		return;
	}
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	if (!input || queueingGroup) return;
	const pick = input.dataset.auditTimingTrack;
	if (pick !== undefined) {
		if (input.checked) timingChosen.add(pick);
		else timingChosen.delete(pick);
		refreshTimingActions();
	}
}

export function handleRepairAuditTimingInput(event: Event): void {
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	const key = input?.dataset.auditTimingExtra;
	if (!input || key === undefined || queueingGroup) return;
	const seconds = Number(input.value);
	const ms = Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0;
	if (ms) timingExtra.set(key, ms);
	else timingExtra.delete(key);
	// Typing a shift ticks the track, clearing it unticks a track that has nothing else to apply.
	const [path, id] = key.split("\n");
	const track = timing?.get(path!)?.tracks.find((candidate) => candidate.id === Number(id));
	const box = byId("repair-audit-timing").querySelector<HTMLInputElement>(`[data-audit-timing-track="${CSS.escape(key)}"]`);
	if (ms) timingChosen.add(key);
	else if (track?.status !== "off") timingChosen.delete(key);
	if (box) box.checked = timingChosen.has(key);
	refreshTimingActions();
}

async function queueSubtitleSync(): Promise<void> {
	if (!audit || queueingGroup) return;
	const currentAudit = audit;
	const files = chosenTimingFiles();
	if (!files.length) return;
	const tracks = files.reduce((sum, file) => sum + file.tracks.length, 0);
	const replaceTarget = (byId("repair-audit-timing-save-mode") as HTMLSelectElement).value === "existing";
	const where = replaceTarget ? "The files are rewritten in place." : "New .repaired.mkv copies are written next to them.";
	if (
		!confirm(
			`Move ${tracks} subtitle track${tracks === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"} to fit ${timingMeasuredWith.kind === "audio" ? "the audio" : "the reference track"}?\n\nOnly the timing of the chosen tracks changes. ${where}`,
		)
	)
		return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderTiming();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} file${files.length === 1 ? "" : "s"}...`;
	try {
		const result = await syncRepairAuditSubtitles({ files, replaceTarget });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			for (const key of [...timingChosen]) if (files.some((file) => key.startsWith(`${file.path}\n`))) timingChosen.delete(key);
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} repair${result.jobIds.length === 1 ? "" : "s"} moving subtitles. Follow their progress in the job list. Audit again after completion to check the timing again.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
	}
}

/** Audio timing results by file path, once a check ran. */
let audioTiming: Map<string, AudioTimingFile> | null = null;
let audioTimingRun: AbortController | null = null;
let audioTimingChecked = 0;
let audioTimingTotal = 0;
let audioTimingError = "";
let audioTimingOpen = false;
/** Audio tracks ticked to move, as `path\nid`. */
const audioTimingChosen = new Set<string>();
/** Extra shift the user typed per audio track, in milliseconds. */
const audioTimingExtra = new Map<string, number>();
/** The track the others are compared with: "first", or "language:<language>" for the first track of it. Kept across audits. */
let audioTimingReferenceChoice = "first";

function audioTimingReference(): AudioTimingReference {
	return audioTimingReferenceChoice.startsWith("language:") ? { language: audioTimingReferenceChoice.slice("language:".length) } : {};
}

/** Files of the audit with more than one audio track, which is what a check compares. */
function audioTimingFiles(): RepairAuditFile[] {
	return (audit?.files ?? []).filter((file) => !queuedPaths.has(file.path) && file.tracks.filter((track) => track.type === "audio").length > 1);
}

/** Languages of the audio tracks in the audit, the most common first. Tags of one language, such as en and eng, count as one. */
function audioTimingLanguages(): string[] {
	const byName = new Map<string, { tag: string; files: number }>();
	for (const file of audit?.files ?? []) {
		const seen = new Map<string, string>();
		for (const track of file.tracks)
			if (track.type === "audio" && track.language && track.language !== "und") seen.set(languageName(track.language), track.language);
		for (const [name, tag] of seen) byName.set(name, { tag: byName.get(name)?.tag ?? tag, files: (byName.get(name)?.files ?? 0) + 1 });
	}
	return [...byName.values()].sort((a, b) => b.files - a.files || a.tag.localeCompare(b.tag)).map((language) => language.tag);
}

function audioTimingReferenceSelect(disabled: boolean): string {
	const languages = audioTimingLanguages();
	if (audioTimingReferenceChoice.startsWith("language:") && !languages.includes(audioTimingReferenceChoice.slice("language:".length)))
		audioTimingReferenceChoice = "first";
	const options = [["first", "First audio track"], ...languages.map((language) => [`language:${language}`, `First ${languageName(language)} track`])];
	return `<label class="repair-audit-save-mode" title="The track you know is in sync with the picture. Every other audio track of the video is compared with it. A video without such a track is compared with its first audio track.">Compare with
		<select class="select-input" id="repair-audit-audio-timing-reference" ${disabled ? "disabled" : ""}>
			${options.map(([value, label]) => `<option value="${escapeHtml(value!)}" ${value === audioTimingReferenceChoice ? "selected" : ""}>${escapeHtml(label!)}</option>`).join("")}
		</select>
	</label>`;
}

function resetAudioTiming(): void {
	audioTimingRun?.abort();
	audioTimingRun = null;
	audioTiming = null;
	audioTimingChecked = 0;
	audioTimingTotal = 0;
	audioTimingError = "";
	audioTimingOpen = false;
	audioTimingChosen.clear();
	audioTimingExtra.clear();
	byId("repair-audit-audio-timing").innerHTML = "";
}

/** Tracks worth showing: everything that does not plainly line up with its reference. */
function audioTimingRows(): Array<{ file: RepairAuditFile; track: AudioTimingTrack }> {
	if (!audioTiming || !audit) return [];
	return audit.files.flatMap((file) => {
		const result = audioTiming!.get(file.path);
		if (!result || queuedPaths.has(file.path)) return [];
		return result.tracks.filter((track) => track.status === "off" || track.status === "unsure").map((track) => ({ file, track }));
	});
}

/** What a ticked track is moved by: what the check found when it is off, plus any extra shift. */
function chosenAudioMove(path: string, track: AudioTimingTrack): AudioTimingSync["files"][number]["tracks"][number] | null {
	const key = timingKey(path, track.id);
	if (!audioTimingChosen.has(key)) return null;
	const found = track.status === "off" && track.map;
	const map = withExtraShift(found ? track.map! : IDENTITY_TIME_MAP, audioTimingExtra.get(key) ?? 0);
	if (isIdentityTimeMap(map)) return null;
	return { trackId: track.id, map, ...(found && track.removed?.length ? { removed: track.removed } : {}) };
}

function chosenAudioTimingFiles(): AudioTimingSync["files"] {
	const byPath = new Map<string, AudioTimingSync["files"][number]["tracks"]>();
	for (const { file, track } of audioTimingRows()) {
		const move = chosenAudioMove(file.path, track);
		if (move) byPath.set(file.path, [...(byPath.get(file.path) ?? []), move]);
	}
	return [...byPath].map(([path, tracks]) => ({ path, tracks }));
}

function audioTimingQueueLabel(): string {
	const files = chosenAudioTimingFiles();
	const tracks = files.reduce((sum, file) => sum + file.tracks.length, 0);
	return tracks ? `Move ${tracks} track${tracks === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}` : "Tick tracks to move";
}

function audioTimingRow(file: RepairAuditFile, track: AudioTimingTrack): string {
	const key = timingKey(file.path, track.id);
	const name = [track.language, track.title && track.title !== track.format ? track.title : "", track.format].filter(Boolean).join(" ");
	let change = "Unsure";
	if (track.status === "off" && track.map) change = `Move ${describeTimeMap(track.map)}`;
	else if (track.map) change = `Maybe ${describeTimeMap(track.map)}`;
	const match = track.matchBefore !== undefined && track.matchAfter !== undefined ? `match ${percent(track.matchBefore)} -> ${percent(track.matchAfter)}` : "";
	const extra = (audioTimingExtra.get(key) ?? 0) / 1000;
	return `<div class="repair-audit-timing-row is-${track.status}">
		<label class="repair-audit-timing-pick">
			<input type="checkbox" data-audit-audio-timing-track="${escapeHtml(key)}" ${audioTimingChosen.has(key) ? "checked" : ""} ${queueingGroup ? "disabled" : ""}>
			<strong title="${escapeHtml(file.filename)}">${escapeHtml(shortFileName(file.filename))}</strong>
			<span>${escapeHtml(name)}</span>
		</label>
		<span class="repair-audit-timing-change">${escapeHtml(change)}</span>
		${match ? `<span class="repair-audit-language-count" title="How well the track matches the reference as it is, and once moved.">${escapeHtml(match)}</span>` : ""}
		<label class="repair-audit-timing-extra" title="Moves the track this much more. Negative plays it earlier.">Extra
			<input class="num-input" type="number" step="0.05" value="${extra || 0}" data-audit-audio-timing-extra="${escapeHtml(key)}" ${queueingGroup ? "disabled" : ""}> s
		</label>
		${track.note ? `<small>${escapeHtml(track.note)}</small>` : ""}
	</div>`;
}

function audioTimingStatusText(): string {
	if (audioTimingRun)
		return `Checking ${audioTimingChecked} of ${audioTimingTotal} files. The audio of every track is read, so this takes a while. No file changes.`;
	if (audioTimingError) return audioTimingError;
	if (!audioTiming) return "Nothing changes until you queue a fix.";
	const results = [...audioTiming.values()];
	const failed = results.filter((file) => file.error).length;
	const tracks = results.flatMap((file) => file.tracks.filter((track) => track.status !== "reference"));
	const synced = tracks.filter((track) => track.status === "synced").length;
	const failedText = failed ? ` ${failed} file${failed === 1 ? "" : "s"} could not be checked.` : "";
	return `${synced} of ${tracks.length} audio track${tracks.length === 1 ? "" : "s"} line up with their reference.${failedText}`;
}

/** Checking that the audio tracks of each video line up with one another, and moving the ones that do not. */
function renderAudioTiming(): void {
	const container = byId("repair-audit-audio-timing");
	const files = audioTimingFiles();
	if (!audit?.files.some((file) => file.tracks.filter((track) => track.type === "audio").length > 1)) {
		container.innerHTML = "";
		return;
	}
	const previous = container.querySelector("details");
	if (previous) audioTimingOpen = previous.open;
	const rows = audioTimingRows();
	const off = rows.filter((row) => row.track.status === "off").length;
	const shown = (file: RepairAuditFile) => !queuedPaths.has(file.path);
	const failed = audit.files.filter((file) => audioTiming?.get(file.path)?.error && shown(file));
	const fellBack = audit.files.filter((file) => audioTiming?.get(file.path)?.referenceNote && shown(file));
	const patterns = timingPatterns(rows.map((row) => row.track));
	const note = !audioTiming
		? "Check whether the audio tracks line up with one another"
		: off
			? `${off} track${off === 1 ? "" : "s"} off`
			: "No track needs moving";
	const busy = queueingGroup || !!audioTimingRun;
	container.innerHTML = `<details class="settings-subsection repair-audit-timing"${audioTimingOpen || (audioTiming && rows.length) ? " open" : ""}>
		<summary>Audio timing <span class="hdr-note">${escapeHtml(note)}</span></summary>
		<div class="settings-subsection-body">
			<p class="repair-audit-fonts-note">Every audio track of a video is compared with a reference track, which is taken as in sync with the picture. Music and effects are the same in every dub, so tracks in different languages can be compared. A track is only offered a move when it matches the reference and matches it better once moved. A track that only starts too early or too late keeps its codec. One with a speed change or a cut is rebuilt and encoded to Opus.</p>
			<div class="repair-audit-language-actions">
				<span class="repair-audit-fonts-stored">${escapeHtml(audioTimingStatusText())}</span>
				${audioTimingReferenceSelect(busy)}
				<button class="btn btn-ghost btn-sm" type="button" data-audit-check-audio-timing ${files.length && !queueingGroup ? "" : "disabled"}>${audioTimingRun ? "Cancel" : audioTiming ? "Check again" : "Check timing"}</button>
			</div>
			${patterns.length ? `<p class="repair-audit-fonts-note">The same change in several files: ${patterns.map((p) => `${escapeHtml(p.label)} in ${p.count} files`).join(", ")}.</p>` : ""}
			${rows.length ? `<div class="repair-audit-timing-list">${rows.map(({ file, track }) => audioTimingRow(file, track)).join("")}</div>` : ""}
			${fellBack.length ? `<p class="repair-audit-fonts-note">${fellBack.map((file) => `${escapeHtml(shortFileName(file.filename))}: ${escapeHtml(audioTiming!.get(file.path)!.referenceNote!)}`).join("<br>")}</p>` : ""}
			${failed.length ? `<p class="repair-audit-fonts-note">${failed.map((file) => `${escapeHtml(shortFileName(file.filename))}: ${escapeHtml(audioTiming!.get(file.path)!.error!)}`).join("<br>")}</p>` : ""}
			${
				rows.length
					? `<div class="repair-audit-language-actions">
				<button class="btn btn-ghost btn-sm" type="button" data-audit-audio-timing-select-off ${off && !busy ? "" : "disabled"}>Select tracks that are off</button>
				<button class="btn btn-ghost btn-sm" type="button" data-audit-audio-timing-clear ${audioTimingChosen.size && !busy ? "" : "disabled"}>Clear</button>
				<label class="repair-audit-save-mode">Save changes to
					<select class="select-input" id="repair-audit-audio-timing-save-mode" ${busy ? "disabled" : ""}>
						<option value="existing" selected>Existing MKV files</option>
						<option value="copies">New .audio.mkv copies</option>
					</select>
				</label>
				<button class="btn btn-primary btn-sm" type="button" data-audit-sync-audio ${chosenAudioTimingFiles().length && !busy ? "" : "disabled"}>${audioTimingQueueLabel()}</button>
			</div>`
					: ""
			}
		</div>
	</details>`;
}

async function checkAudioTimingOfAudit(): Promise<void> {
	if (audioTimingRun) {
		audioTimingRun.abort();
		return;
	}
	if (!audit) return;
	const currentAudit = audit;
	const controller = new AbortController();
	const paths = audioTimingFiles().map((file) => file.path);
	const results = new Map<string, AudioTimingFile>();
	const reference = audioTimingReference();
	audioTimingRun = controller;
	audioTimingChecked = 0;
	audioTimingTotal = paths.length;
	audioTimingError = "";
	audioTimingOpen = true;
	audioTiming = null;
	audioTimingChosen.clear();
	audioTimingExtra.clear();
	renderAudioTiming();
	try {
		for (let offset = 0; offset < paths.length; offset += 2) {
			const batch = await checkAudioTiming(paths.slice(offset, offset + 2), reference, controller.signal);
			if (audit !== currentAudit) return;
			for (const file of batch.files) results.set(file.path, file);
			audioTimingChecked = Math.min(paths.length, offset + 2);
			renderAudioTiming();
		}
		audioTiming = results;
		for (const [path, file] of results) for (const track of file.tracks) if (track.status === "off") audioTimingChosen.add(timingKey(path, track.id));
	} catch (error) {
		if (audit === currentAudit && !controller.signal.aborted) audioTimingError = errorMessage(error);
	} finally {
		if (audioTimingRun === controller) audioTimingRun = null;
		if (audit === currentAudit) renderAudioTiming();
	}
}

export function handleRepairAuditAudioTimingClick(event: MouseEvent): void {
	if (queueingGroup || !audit) return;
	const target = event.target instanceof Element ? event.target : null;
	if (target?.closest("[data-audit-check-audio-timing]")) {
		void checkAudioTimingOfAudit();
		return;
	}
	if (audioTimingRun) return;
	if (target?.closest("[data-audit-audio-timing-select-off]")) {
		for (const { file, track } of audioTimingRows()) if (track.status === "off") audioTimingChosen.add(timingKey(file.path, track.id));
		renderAudioTiming();
	}
	if (target?.closest("[data-audit-audio-timing-clear]")) {
		audioTimingChosen.clear();
		renderAudioTiming();
	}
	if (target?.closest("[data-audit-sync-audio]")) void queueAudioSync();
}

/** Keeps the queue button in step without redrawing, so typing in a field keeps its focus. */
function refreshAudioTimingActions(): void {
	const container = byId("repair-audit-audio-timing");
	const button = container.querySelector<HTMLButtonElement>("[data-audit-sync-audio]");
	if (button) {
		button.textContent = audioTimingQueueLabel();
		button.disabled = !chosenAudioTimingFiles().length || queueingGroup || !!audioTimingRun;
	}
	const clear = container.querySelector<HTMLButtonElement>("[data-audit-audio-timing-clear]");
	if (clear) clear.disabled = !audioTimingChosen.size || queueingGroup || !!audioTimingRun;
}

export function handleRepairAuditAudioTimingChange(event: Event): void {
	if (event.target instanceof HTMLSelectElement && event.target.id === "repair-audit-audio-timing-reference") {
		audioTimingReferenceChoice = event.target.value;
		return;
	}
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	if (!input || queueingGroup) return;
	const pick = input.dataset.auditAudioTimingTrack;
	if (pick !== undefined) {
		if (input.checked) audioTimingChosen.add(pick);
		else audioTimingChosen.delete(pick);
		refreshAudioTimingActions();
	}
}

export function handleRepairAuditAudioTimingInput(event: Event): void {
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	const key = input?.dataset.auditAudioTimingExtra;
	if (!input || key === undefined || queueingGroup) return;
	const seconds = Number(input.value);
	const ms = Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0;
	if (ms) audioTimingExtra.set(key, ms);
	else audioTimingExtra.delete(key);
	// Typing a shift ticks the track, clearing it unticks a track that has nothing else to apply.
	const [path, id] = key.split("\n");
	const track = audioTiming?.get(path!)?.tracks.find((candidate) => candidate.id === Number(id));
	const box = byId("repair-audit-audio-timing").querySelector<HTMLInputElement>(`[data-audit-audio-timing-track="${CSS.escape(key)}"]`);
	if (ms) audioTimingChosen.add(key);
	else if (track?.status !== "off") audioTimingChosen.delete(key);
	if (box) box.checked = audioTimingChosen.has(key);
	refreshAudioTimingActions();
}

async function queueAudioSync(): Promise<void> {
	if (!audit || queueingGroup) return;
	const currentAudit = audit;
	const files = chosenAudioTimingFiles();
	if (!files.length) return;
	const tracks = files.reduce((sum, file) => sum + file.tracks.length, 0);
	const replaceTarget = (byId("repair-audit-audio-timing-save-mode") as HTMLSelectElement).value === "existing";
	const where = replaceTarget ? "The files are rewritten in place." : "New .audio.mkv copies are written next to them.";
	if (
		!confirm(
			`Move ${tracks} audio track${tracks === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}?\n\nOnly the timing of the chosen tracks changes. ${where}`,
		)
	)
		return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderAudioTiming();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} file${files.length === 1 ? "" : "s"}...`;
	try {
		const result = await syncAudioTiming({ files, replaceTarget });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			for (const key of [...audioTimingChosen]) if (files.some((file) => key.startsWith(`${file.path}\n`))) audioTimingChosen.delete(key);
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} job${result.jobIds.length === 1 ? "" : "s"} moving audio tracks. Follow their progress in the job list. Audit again after completion to check the timing again.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
	}
}

const languageNames = (() => {
	try {
		return new Intl.DisplayNames(["en"], { type: "language" });
	} catch {
		return null;
	}
})();

function languageName(tag: string): string {
	try {
		return languageNames?.of(tag) ?? tag;
	} catch {
		return tag;
	}
}

/** The episode code of a file name, such as S01E12, or the whole name. */
function shortFileName(name: string): string {
	return name.match(/S\d{1,2}E\d{1,4}/i)?.[0]?.toUpperCase() ?? name;
}

function languageRow(lang: RepairAuditLanguage, total: number): string {
	const complete = lang.fileCount === total;
	const missing = lang.missingFrom.map(shortFileName);
	const missingText = complete ? "" : missing.length > 8 ? `missing in ${missing.length} files` : `missing in ${missing.join(", ")}`;
	return `<label class="repair-audit-language${complete ? "" : " is-partial"}" title="${escapeHtml(lang.missingFrom.join("\n"))}">
		<input type="checkbox" data-audit-remove-language="${escapeHtml(lang.language)}" ${removeLanguages.has(lang.language) ? "checked" : ""} ${queueingGroup ? "disabled" : ""}>
		<strong>${escapeHtml(lang.language)}</strong>
		<span>${escapeHtml(languageName(lang.language))}</span>
		<span class="repair-audit-language-count">${lang.fileCount}/${total}</span>
		${lang.trackCount > lang.fileCount ? `<span class="repair-audit-language-count">${lang.trackCount} tracks</span>` : ""}
		${missingText ? `<small>${escapeHtml(missingText)}</small>` : ""}
	</label>`;
}

/** The subtitle languages of the folder, which files lack each, and removing chosen ones from every file. */
function renderLanguages(): void {
	const container = byId("repair-audit-languages");
	const languages = audit?.languages ?? [];
	const total = audit?.files.length ?? 0;
	if (!languages.length || !total) {
		container.innerHTML = "";
		return;
	}
	const previous = container.querySelector("details");
	if (previous) languagesOpen = previous.open;
	const complete = languages.filter((lang) => lang.fileCount === total);
	const partial = languages.filter((lang) => lang.fileCount < total);
	languagesOpen ??= partial.length > 0;
	const affected = audit!.files.filter((file) => file.tracks.some((track) => track.type === "subtitles" && removeLanguages.has(track.language)));
	const unordered = audit!.files.filter((file) => file.subtitlesOutOfOrder && !queuedPaths.has(file.path)).length;
	const summary = partial.length ? `${complete.length} on all ${total} files, ${partial.length} on only some` : `All ${complete.length} on every file`;
	const section = (title: string, list: RepairAuditLanguage[]) =>
		list.length
			? `<div class="repair-audit-language-section"><strong>${title}</strong><div class="repair-audit-language-list">${list.map((lang) => languageRow(lang, total)).join("")}</div></div>`
			: "";
	container.innerHTML = `<details class="settings-subsection repair-audit-languages"${languagesOpen ? " open" : ""}>
		<summary>Subtitle languages <span class="hdr-note">${escapeHtml(summary)}</span></summary>
		<div class="settings-subsection-body">
			${section("On only some files", partial)}
			${section("On every file", complete)}
			<div class="repair-audit-language-actions">
				<button class="btn btn-ghost btn-sm" type="button" data-audit-select-partial ${partial.length && !queueingGroup ? "" : "disabled"}>Select the ones on only some files</button>
				<label class="repair-audit-save-mode">Save changes to
					<select class="select-input" id="repair-audit-languages-save-mode" ${queueingGroup ? "disabled" : ""}>
						<option value="existing" selected>Existing MKV files</option>
						<option value="copies">New .repaired.mkv copies</option>
					</select>
				</label>
				<button class="btn btn-primary btn-sm" type="button" data-audit-remove-languages ${removeLanguages.size && affected.length && !queueingGroup ? "" : "disabled"}>
					Remove ${removeLanguages.size} language${removeLanguages.size === 1 ? "" : "s"} from ${affected.length} file${affected.length === 1 ? "" : "s"}
				</button>
				<button class="btn btn-ghost btn-sm" type="button" data-audit-order-subtitles title="Orders subtitles the way an encode does: by the language priority, kind, format and source priority in the Default settings" ${unordered && !queueingGroup ? "" : "disabled"}>
					${unordered ? `Order subtitles in ${unordered} file${unordered === 1 ? "" : "s"}` : "Subtitles are in order"}
				</button>
			</div>
		</div>
	</details>`;
}

export function handleRepairAuditLanguagesChange(event: Event): void {
	const input = event.target instanceof HTMLInputElement ? event.target : null;
	const language = input?.dataset.auditRemoveLanguage;
	if (!input || language === undefined || queueingGroup) return;
	if (input.checked) removeLanguages.add(language);
	else removeLanguages.delete(language);
	renderLanguages();
}

export function handleRepairAuditLanguagesClick(event: MouseEvent): void {
	if (queueingGroup || !audit) return;
	const target = event.target instanceof Element ? event.target : null;
	if (target?.closest("[data-audit-select-partial]")) {
		for (const lang of audit.languages) if (lang.fileCount < audit.files.length) removeLanguages.add(lang.language);
		renderLanguages();
		return;
	}
	if (target?.closest("[data-audit-remove-languages]")) void queueLanguageRemoval();
	if (target?.closest("[data-audit-order-subtitles]")) void queueSubtitleOrder();
}

async function queueSubtitleOrder(): Promise<void> {
	if (!audit || queueingGroup) return;
	const currentAudit = audit;
	const files = audit.files.filter((file) => file.subtitlesOutOfOrder && !queuedPaths.has(file.path));
	if (!files.length) return;
	const replaceTarget = (byId("repair-audit-languages-save-mode") as HTMLSelectElement).value === "existing";
	const where = replaceTarget ? "The files are rewritten in place." : "New .repaired.mkv copies are written next to them.";
	if (!confirm(`Order the subtitles of ${files.length} file${files.length === 1 ? "" : "s"} by the Default settings?\n\nOnly the order changes. ${where}`))
		return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderLanguages();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} file${files.length === 1 ? "" : "s"}...`;
	try {
		const result = await orderRepairAuditSubtitles({ paths: files.map((file) => file.path), replaceTarget });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} repair${result.jobIds.length === 1 ? "" : "s"} ordering subtitles. Follow their progress in the job list. Audit again after completion to see the updated tracks.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
	}
}

async function queueLanguageRemoval(): Promise<void> {
	if (!audit || !removeLanguages.size || queueingGroup) return;
	const currentAudit = audit;
	const languages = [...removeLanguages];
	const files = audit.files.filter((file) => file.tracks.some((track) => track.type === "subtitles" && removeLanguages.has(track.language)));
	if (!files.length) return;
	const busy = files.find((file) => queuedPaths.has(file.path));
	if (busy) {
		byId("repair-audit-status").textContent = `${busy.filename} already has queued changes. Audit again after they finish.`;
		return;
	}
	const replaceTarget = (byId("repair-audit-languages-save-mode") as HTMLSelectElement).value === "existing";
	const where = replaceTarget ? "The files are rewritten in place." : "New .repaired.mkv copies are written next to them.";
	if (!confirm(`Remove every subtitle track in ${languages.join(", ")} from ${files.length} file${files.length === 1 ? "" : "s"}?\n\n${where}`)) return;
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	renderLanguages();
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} files...`;
	try {
		const result = await removeRepairAuditLanguages({ paths: files.map((file) => file.path), languages, replaceTarget });
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			removeLanguages.clear();
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} repairs removing ${languages.join(", ")}. Follow their progress in the job list. Audit again after completion to see the updated tracks.`;
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (audit === currentAudit) renderAudit();
	}
}

async function loadAudit(options: { path?: string; jobIds?: string[] }, label?: string): Promise<void> {
	if (queueingGroup) return;
	audit = null;
	selectedPath = "";
	editingGroup = null;
	groupSubtitles = [];
	groupAudio = [];
	audioOrder = [];
	subtitleOrder = [];
	removedSubtitles.clear();
	removedAudio.clear();
	queuedPaths.clear();
	removeLanguages.clear();
	languagesOpen = null;
	analyzing?.abort();
	analyzing = null;
	savings = null;
	savingsError = "";
	byId("repair-audit-overruns").innerHTML = "";
	resetTiming();
	resetAudioTiming();
	byId("repair-audit-languages").innerHTML = "";
	byId("repair-audit-fonts").innerHTML = "";
	void loadOriginals();
	byId("repair-audit-status").textContent = "";
	byId("repair-audit-modal").style.display = "";
	byId("repair-audit-title-note").textContent = label || options.path || "Completed encoding folder";
	byId("repair-audit-summary").innerHTML = '<span class="library-loading">Inspecting MKV metadata...</span>';
	byId("repair-audit-groups").innerHTML = "";
	byId("repair-audit-files").innerHTML = "";
	byId("repair-audit-details").innerHTML = "";
	buttonById("repair-audit-open-btn").disabled = true;
	try {
		audit = await fetchRepairFolderAudit(options);
		selectedPath = audit.files.find((file) => file.group > 0)?.path || audit.files[0]?.path || "";
		renderAudit();
	} catch (error) {
		byId("repair-audit-summary").innerHTML = `<span class="repair-audit-error">${escapeHtml(errorMessage(error))}</span>`;
	}
}

export function openRepairAuditFolder(path: string): Promise<void> {
	return loadAudit({ path });
}

export function openRepairAuditJobs(jobIds: string[], label?: string): Promise<void> {
	return loadAudit({ jobIds }, label);
}

export function openRepairAuditPicker(): void {
	openRepairFolderPicker(openRepairAuditFolder, "Choose folder to audit");
}

export function closeRepairAudit(): void {
	byId("repair-audit-modal").style.display = "none";
}

export function closeRepairAuditIfOutside(event: MouseEvent): void {
	if (event.target === event.currentTarget) closeRepairAudit();
}

async function downloadAuditTrack(button: HTMLButtonElement): Promise<void> {
	const file = selectedFile();
	const track = file?.tracks.find((t) => t.id === Number(button.dataset.auditDownload));
	if (!file || !track) return;
	const status = byId("repair-audit-status");
	status.textContent = "";
	button.disabled = true;
	button.textContent = "Downloading...";
	try {
		await (track.type === "audio" ? downloadAudioTrack : downloadSubtitleTrack)(file.path, track.id);
	} catch (error) {
		status.textContent = errorMessage(error);
	} finally {
		button.disabled = false;
		button.textContent = "Download";
	}
}

export function handleRepairAuditClick(event: MouseEvent): void {
	if (queueingGroup) return;
	const download = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-audit-download]") : null;
	if (download) {
		if (!download.disabled) void downloadAuditTrack(download);
		return;
	}
	const element =
		event.target instanceof Element
			? event.target.closest<HTMLElement>(
					"[data-audit-select], [data-audit-edit-group], [data-audit-cancel-group], [data-audit-queue-group], [data-audit-move], [data-audit-remove-subtitle], [data-audit-remove-audio]",
				)
			: null;
	if (!element || (element instanceof HTMLButtonElement && element.disabled)) return;
	if (element.dataset.auditMove) {
		moveGroupTrack(
			element.dataset.auditKind === "audio" ? "audio" : "subtitle",
			Number(element.dataset.auditTrack),
			element.dataset.auditMove === "up" ? -1 : 1,
		);
		return;
	}
	if (element.dataset.auditRemoveSubtitle !== undefined) {
		toggleTrackRemoval("subtitle", Number(element.dataset.auditRemoveSubtitle));
		return;
	}
	if (element.dataset.auditRemoveAudio !== undefined) {
		toggleTrackRemoval("audio", Number(element.dataset.auditRemoveAudio));
		return;
	}
	if (element.hasAttribute("data-audit-edit-group")) {
		editingGroup = Number(element.dataset.auditEditGroup);
		const tracks = groupFiles()[0]?.tracks || [];
		groupSubtitles = tracks.filter((track) => track.type === "subtitles").map(subtitleMetadata);
		groupAudio = tracks.filter((track) => track.type === "audio").map(audioMetadata);
		originalSubtitles = groupSubtitles.map((track) => ({ ...track }));
		originalAudio = JSON.stringify(groupAudio);
		audioOrder = groupAudio.map((_, index) => index);
		subtitleOrder = groupSubtitles.map((_, index) => index);
		removedSubtitles.clear();
		removedAudio.clear();
		byId("repair-audit-status").textContent = "";
		renderDetails();
		return;
	}
	if (element.hasAttribute("data-audit-queue-group")) {
		void queueAuditGroup();
		return;
	}
	editingGroup = null;
	if (element.hasAttribute("data-audit-cancel-group")) {
		renderDetails();
		return;
	}
	if (!element.dataset.auditSelect) return;
	selectedPath = element.dataset.auditSelect;
	renderFileList();
	renderDetails();
}

function toggleTrackRemoval(kind: "audio" | "subtitle", index: number): void {
	const removed = kind === "audio" ? removedAudio : removedSubtitles;
	if (removed.has(index)) removed.delete(index);
	else removed.add(index);
	const saveMode = (byId("repair-audit-group-save-mode") as HTMLSelectElement).value;
	renderGroupEditor();
	(byId("repair-audit-group-save-mode") as HTMLSelectElement).value = saveMode;
	byId("repair-audit-details").querySelector<HTMLButtonElement>(`[data-audit-remove-${kind}="${index}"]`)?.focus();
}

function moveGroupTrack(kind: "audio" | "subtitle", index: number, step: number): void {
	const order = kind === "audio" ? audioOrder : subtitleOrder;
	const from = order.indexOf(index);
	const to = from + step;
	if (from < 0 || to < 0 || to >= order.length) return;
	[order[from], order[to]] = [order[to]!, order[from]!];
	const saveMode = (byId("repair-audit-group-save-mode") as HTMLSelectElement).value;
	renderGroupEditor();
	(byId("repair-audit-group-save-mode") as HTMLSelectElement).value = saveMode;
	byId("repair-audit-details")
		.querySelector<HTMLButtonElement>(`[data-audit-move="${step < 0 ? "up" : "down"}"][data-audit-kind="${kind}"][data-audit-track="${index}"]:not(:disabled)`)
		?.focus();
}

export function handleRepairAuditInput(event: Event): void {
	if (queueingGroup || !(event.target instanceof HTMLInputElement)) return;
	const input = event.target;
	const { auditKind, auditTrack, auditField } = input.dataset;
	if (auditTrack === undefined || !auditField) return;
	const index = Number(auditTrack);
	if (auditKind === "audio") {
		const track = groupAudio[index];
		if (!track) return;
		if (auditField === "title" || auditField === "language") track[auditField] = input.value;
		else {
			const flag = audioFlags.find(([field]) => field === auditField)?.[0];
			if (!flag) return;
			track[flag] = input.checked;
		}
	} else {
		const track = groupSubtitles[index];
		if (!track) return;
		if (auditField === "title" || auditField === "language") track[auditField] = input.value;
		else {
			const flag = subtitleFlags.find(([field]) => field === auditField)?.[0];
			if (!flag) return;
			track[flag] = input.checked;
		}
	}
	buttonById("repair-audit-group-queue").disabled = !anyGroupEdit(groupEdited());
}

async function queueAuditGroup(): Promise<void> {
	const files = groupFiles();
	const edited = groupEdited();
	if (queueingGroup || !files.length || !anyGroupEdit(edited)) return;
	const currentAudit = audit;
	const replaceTarget = (byId("repair-audit-group-save-mode") as HTMLSelectElement).value === "existing";
	if (edited.removed || edited.removedAudio) {
		const describe = (kind: string, removed: Set<number>, list: { title: string; language: string }[]) => {
			if (!removed.size) return "";
			const names = [...removed].map((index) => list[index]!.title || list[index]!.language).join(", ");
			return `${removed.size} ${kind} track${removed.size === 1 ? "" : "s"} (${names})`;
		};
		const what = [describe("audio", removedAudio, groupAudio), describe("subtitle", removedSubtitles, groupSubtitles)].filter(Boolean).join(" and ");
		const noAudio = removedAudio.size && removedAudio.size === groupAudio.length ? "\n\nThe files will have no audio left." : "";
		if (!confirm(`Remove ${what} from ${files.length} file${files.length === 1 ? "" : "s"}?${noAudio}`)) return;
	}
	queueingGroup = true;
	buttonById("repair-audit-pick-folder-btn").disabled = true;
	const fields = byId("repair-audit-details").querySelector("fieldset");
	if (fields) fields.disabled = true;
	byId("repair-audit-status").textContent = `Validating and queueing changes for ${files.length} files...`;
	try {
		const result = await createRepairAuditGroupJobs({
			paths: files.map((file) => file.path),
			expectedTracks: files[0]!.tracks,
			subtitles: groupSubtitles,
			...(edited.audio ? { audio: groupAudio } : {}),
			...(edited.audioOrder ? { audioOrder } : {}),
			...(edited.removedAudio ? { removeAudio: [...removedAudio] } : {}),
			...(edited.subtitleOrder ? { subtitleOrder } : {}),
			...(edited.removed ? { removeSubtitles: [...removedSubtitles] } : {}),
			replaceTarget,
		});
		if (audit === currentAudit) {
			files.forEach((file) => queuedPaths.add(file.path));
			editingGroup = null;
			byId("repair-audit-status").textContent =
				`Queued ${result.jobIds.length} repairs for group ${files[0]!.groupLabel}. Follow their progress in the job list. Audit again after completion to see the updated metadata.`;
			renderAudit();
		}
		void update().catch(() => {});
	} catch (error) {
		if (audit === currentAudit) byId("repair-audit-status").textContent = errorMessage(error);
	} finally {
		queueingGroup = false;
		buttonById("repair-audit-pick-folder-btn").disabled = false;
		if (fields?.isConnected) fields.disabled = false;
	}
}

export function openSelectedAuditRepair(): void {
	const file = selectedFile();
	if (!file || !audit) return;
	closeRepairAudit();
	void openRepairPaths(file.path, file.sourcePath);
}
