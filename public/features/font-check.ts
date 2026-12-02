import type {
	FontCheckFile,
	FontCheckFont,
	FontCheckFontLanguage,
	FontCheckGap,
	FontCheckMissing,
	FontCheckProgress,
	FontCheckResult,
	FontCheckUnused,
	SubtitleFileFontSource,
} from "../types";
import {
	cancelFontCheck,
	createFontCheckJobs,
	fetchFontCheck,
	fetchFontCheckFont,
	fetchFonts,
	startFontCheck,
	uploadLibraryFont,
	uploadSubtitleFont,
} from "../api/client";
import { buttonById, byId, inputById } from "../shared/dom";
import { errorMessage } from "../shared/errors";
import { openMkvVideosPicker, openRepairFolderPicker } from "./repair";
import { update } from "./polling";

/** How a missing font is fixed: an uploaded or library font named like it, or another font the subtitles point at instead. */
type Fix = { kind: "upload" } | { kind: "library"; family: string } | { kind: "map"; to: string };

/** A family of the font library, with every name its faces answer to and their size together. */
interface LibraryFamily {
	family: string;
	names: Set<string>;
	size: number;
}

const CLOSEST = "__closest__";
/** Gives a font Rabbit cut down the characters it lacks back from its full copy. */
const RESTORE = "__restore__";

/** A folder to check, or the videos chosen one by one. Only one of them is set. */
let folder = "";
let videos: string[] = [];
let scanId = "";
let progress: FontCheckProgress | null = null;
let result: FontCheckResult | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let queueing = false;
let library: LibraryFamily[] = [];
let addingToLibrary = false;
const uploads = new Map<string, SubtitleFileFontSource>();
const fixes = new Map<string, Fix>();
/** The family each gap's text is drawn in instead, by gap key. */
const gapFixes = new Map<string, string>();
/** Unused families to remove, by key. */
const removals = new Set<string>();
/** The family each font's text is drawn in instead, by font key. */
const replacements = new Map<string, string>();
/** Fonts whose list of videos is open, by key. */
const openEpisodes = new Set<string>();
/** Preview fonts loaded or loading, by scan and id. */
const previewFonts = new Map<string, Promise<void>>();

const escapeHtml = (value: unknown): string =>
	String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const normalize = (name: string): string => name.trim().toLowerCase().replace(/^@/, "");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const scanning = () => !!progress && !progress.result && !progress.error;
const size = (bytes: number) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

async function loadLibrary(): Promise<void> {
	const families = new Map<string, LibraryFamily>();
	for (const group of await fetchFonts()) {
		for (const face of group.faces ?? []) {
			const key = normalize(face.family);
			const entry = families.get(key) ?? { family: face.family, names: new Set<string>(), size: 0 };
			for (const name of face.names ?? []) entry.names.add(name);
			entry.names.add(key);
			entry.size += face.size ?? 0;
			families.set(key, entry);
		}
	}
	library = [...families.values()].sort((a, b) => a.family.localeCompare(b.family));
}

/** The library family that already has the missing font's name, so it is attached as it is. */
const libraryMatch = (key: string) => library.find((family) => family.names.has(key));

function setError(message: string): void {
	const error = byId("fontcheck-error");
	error.textContent = message;
	error.style.display = message ? "" : "none";
}

interface Target {
	family: string;
	label: string;
}

/**
 * Fonts a mapping can point at, in three groups. The ones the videos carry
 * cost no space. Library and uploaded fonts are attached to the videos that
 * lack them.
 */
function mapTargets(except: string, closest?: string): { carried: Target[]; library: Target[]; uploaded: Target[] } {
	const total = result?.files.length ?? 0;
	const taken = new Set([except]);
	const carried = (result?.families ?? [])
		.filter((f) => normalize(f.family) !== except)
		.map((f) => {
			taken.add(normalize(f.family));
			const where = f.files === total ? "in every video" : `in ${f.files} of ${total}`;
			return { family: f.family, label: `${f.family} (${where}${f.family === closest ? ", closest" : ""})` };
		})
		.sort((a, b) => Number(b.family === closest) - Number(a.family === closest));
	const uploaded: Target[] = [];
	for (const [key, font] of uploads) {
		if (key === except || taken.has(normalize(font.family))) continue;
		taken.add(normalize(font.family));
		uploaded.push({ family: font.family, label: `${font.family} (uploaded, attached)` });
	}
	// Smallest first, as each one is attached to every video that lacks it.
	const fromLibrary = library
		.filter((family) => !taken.has(normalize(family.family)))
		.sort((a, b) => a.size - b.size)
		.map((family) => ({ family: family.family, label: `${family.family} (attached, +${size(family.size)})` }));
	return { carried, library: fromLibrary, uploaded };
}

function targetOptions(targets: ReturnType<typeof mapTargets>, value: (family: string) => string): string {
	const group = (label: string, list: Target[]) =>
		list.length
			? `<optgroup label="${escapeHtml(label)}">${list.map((t) => `<option value="${escapeHtml(value(t.family))}">Use ${escapeHtml(t.label)}</option>`).join("")}</optgroup>`
			: "";
	return group("Already in the videos, no extra size", targets.carried) + group("From the font library", targets.library) + group("Uploaded", targets.uploaded);
}

/** The videos the chosen fixes reach, and the ones a mapping cannot, as the server will plan them. */
function reach(): { files: number; unreachable: number } {
	if (!result) return { files: 0, unreachable: 0 };
	const brought = new Set([...[...uploads.values()].map((font) => font.family), ...library.map((family) => family.family)].map(normalize));
	let files = 0;
	let unreachable = 0;
	for (const file of result.files) {
		if (file.error) continue;
		const families = new Set(file.families.map(normalize));
		let fixed = false;
		for (const key of file.missing) {
			const fix = fixes.get(key);
			if (fix?.kind === "upload" || fix?.kind === "library") fixed = true;
			else if (fix?.kind === "map") {
				if (families.has(normalize(fix.to)) || brought.has(normalize(fix.to))) fixed = true;
				else unreachable++;
			}
		}
		for (const gap of file.gaps ?? []) {
			const to = gapFixes.get(gap.key);
			if (!to) continue;
			if (to === RESTORE) {
				if (gap.restorable) fixed = true;
				else unreachable++;
				continue;
			}
			if (gap.fits.some((f) => normalize(f.family) === normalize(to))) fixed = true;
			else unreachable++;
		}
		if (file.unused?.some((family) => removals.has(family.key))) fixed = true;
		for (const font of file.fonts ?? []) {
			if (font.rabbit) continue;
			const chosen = [...replacements].filter(([key]) => key.split("\n")[0] === font.key);
			if (chosen.length && !font.tracks.length) fixed = true;
			for (const [key, to] of chosen) {
				const tracks = font.tracks.filter((t) => trackLabel(file, t.id) === key.split("\n")[1]);
				if (!tracks.length) continue;
				if (tracks.every((t) => t.fits.some((f) => normalize(f.family) === normalize(to)))) fixed = true;
				else unreachable++;
			}
		}
		if (fixed) files++;
	}
	return { files, unreachable };
}

const trackLabel = (file: FontCheckFile, id: number) => file.tracks.find((t) => t.id === id)?.language || "und";

const replacementKey = (font: FontCheckFont, language: string) => `${font.key}\n${language}`;

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));

function selectionHtml(): string {
	const named = (name: string, title: string, where: string) =>
		`<span class="repair-file-name" title="${escapeHtml(title)}">${escapeHtml(name)}</span><span class="repair-file-folder">${escapeHtml(where)}</span>`;
	if (folder) return named(fileName(folder), folder, folder);
	if (videos.length === 1) return named(fileName(videos[0]!), videos[0]!, folderOf(videos[0]!));
	if (videos.length) {
		const folders = [...new Set(videos.map(folderOf))];
		return named(`${videos.length} videos`, videos.map(fileName).join("\n"), folders.length === 1 ? folders[0]! : `${folders.length} folders`);
	}
	return '<span class="repair-file-empty">No folder or videos selected</span>';
}

function renderFolder(): void {
	byId("fontcheck-selection").innerHTML = selectionHtml();
	byId("fontcheck-pick-videos-btn").textContent = videos.length ? "Change videos..." : "Choose videos...";
	const scan = buttonById("fontcheck-scan-btn");
	scan.disabled = !(folder || videos.length) || queueing;
	scan.textContent = scanning() ? "Cancel" : result ? "Check again" : "Check fonts";
	// Subfolders only mean something for a folder.
	const recursive = inputById("fontcheck-recursive");
	recursive.disabled = scanning();
	recursive.closest("label")!.style.display = videos.length ? "none" : "";
}

function renderProgress(): void {
	const line = byId("fontcheck-progress");
	if (scanning()) line.textContent = `Reading subtitles, ${progress!.done} of ${progress!.total}${progress!.current ? `: ${progress!.current}` : ""}`;
	else if (!result) line.textContent = "Every subtitle line is read, so each video is read from disk once.";
	else line.textContent = "";
}

function fixSelect(font: FontCheckMissing): string {
	const fix = fixes.get(font.key);
	const value = fix?.kind === "upload" ? "upload" : fix?.kind === "library" ? `library:${fix.family}` : fix?.kind === "map" ? `map:${fix.to}` : "";
	const match = libraryMatch(font.key);
	const attach = [
		...(uploads.has(font.key) ? [`<option value="upload">Attach the uploaded font</option>`] : []),
		...(match
			? [`<option value="library:${escapeHtml(match.family)}">Attach ${escapeHtml(match.family)} from the library (+${size(match.size)})</option>`]
			: []),
	];
	const options =
		`<option value="">Leave missing</option>` +
		(attach.length ? `<optgroup label="The font itself">${attach.join("")}</optgroup>` : "") +
		targetOptions(mapTargets(font.key, font.closest), (family) => `map:${family}`);
	const selected = `value="${escapeHtml(value)}"`;
	return `<select class="select-input" data-fontcheck-fix="${escapeHtml(font.key)}" ${queueing ? "disabled" : ""}>${
		value ? options.replace(`<option ${selected}`, `<option selected ${selected}`) : options
	}</select>`;
}

function fontRow(font: FontCheckMissing): string {
	const upload = uploads.get(font.key);
	const total = result?.files.length ?? 0;
	const fixed = fixes.has(font.key);
	const detail = upload
		? `<small class="is-ok">Uploaded ${escapeHtml(upload.fileName)}${upload.renamedFrom ? `, renamed from ${escapeHtml(upload.renamedFrom)}` : ""}</small>`
		: libraryMatch(font.key)
			? '<small class="is-ok">In the font library</small>'
			: font.windows
				? '<small title="Players on Windows have it. TVs, phones and Linux often do not.">Comes with Windows</small>'
				: "";
	return `<div class="subfiles-font${fixed ? "" : " is-missing"}">
		<span class="subfiles-font-name" style="font-family: ${escapeHtml(JSON.stringify(font.name))}, var(--font-body)">${escapeHtml(font.name)}</span>
		<span class="subfiles-font-used">${font.files === total ? "every video" : plural(font.files, "video")}</span>
		<span class="fontcheck-fix">${fixSelect(font)}</span>
		${detail}
		<span class="subfiles-font-actions">
			<label class="btn btn-ghost btn-sm${queueing ? " is-disabled" : ""}">${upload ? "Replace..." : "Upload..."}<input type="file" accept=".ttf,.otf,.ttc,.otc" data-fontcheck-upload="${escapeHtml(font.key)}" hidden ${queueing ? "disabled" : ""}></label>
		</span>
	</div>`;
}

const MAX_SHOWN_CHARS = 40;

/** Characters as a list to read, a combining mark drawn on a dotted circle so it shows alone. */
const shownChars = (text: string) => {
	const all = [...text].map((ch) => (/\p{M}/u.test(ch) ? `\u25cc${ch}` : ch));
	return all.length > MAX_SHOWN_CHARS ? `${all.slice(0, MAX_SHOWN_CHARS).join(" ")} and ${all.length - MAX_SHOWN_CHARS} more` : all.join(" ");
};

function gapSelect(gap: FontCheckGap): string {
	const chosen = gapFixes.get(gap.key) ?? "";
	const option = (family: string, label: string) =>
		`<option value="${escapeHtml(family)}"${normalize(family) === normalize(chosen) ? " selected" : ""}>${escapeHtml(label)}</option>`;
	const carried = gap.fallbacks.filter((f) => !f.library);
	const fromLibrary = gap.fallbacks.filter((f) => f.library);
	const group = (label: string, options: string[]) => (options.length ? `<optgroup label="${escapeHtml(label)}">${options.join("")}</optgroup>` : "");
	const leaves = (f: FontCheckGap["fallbacks"][number]) => (f.left ? `, leaves ${[...f.left].length} undrawn` : "");
	const restore = gap.restorable
		? `<option value="${RESTORE}"${chosen === RESTORE ? " selected" : ""}>Give back the characters Rabbit cut out (${gap.restorable === gap.files ? "every video" : `${gap.restorable} of ${gap.files} videos`})</option>`
		: "";
	return `<select class="select-input" data-fontcheck-gap="${escapeHtml(gap.key)}" ${queueing ? "disabled" : ""}>
		<option value="">Leave as it is</option>
		${group("The font itself", restore ? [restore] : [])}
		${group(
			"Already in the videos, no extra size",
			carried.map((f) => option(f.family, `Use ${f.family} (${f.files === gap.files ? "every video" : `${f.files} of ${gap.files} videos`}${leaves(f)})`)),
		)}
		${group(
			"From the font library",
			fromLibrary.map((f) => option(f.family, `Use ${f.family} (attached, +${size(f.library!.size)}${leaves(f)})`)),
		)}
	</select>`;
}

function gapRow(gap: FontCheckGap): string {
	const chosen = gapFixes.get(gap.key);
	const fallback = chosen ? gap.fallbacks.find((f) => normalize(f.family) === normalize(chosen)) : undefined;
	const tracks = gap.languages.length ? ` in the ${gap.languages.join(", ")} subtitles` : "";
	const notes = [`Missing ${shownChars(gap.missing)}${tracks}.`];
	if (fallback?.keep) notes.push(`${shownChars(fallback.keep)} stays in ${gap.font}, as ${fallback.family} lacks it.`);
	if (fallback?.left) notes.push(`Tried on the lines, ${fallback.family} still leaves ${shownChars(fallback.left)} without a font that draws it.`);
	if (chosen === RESTORE) notes.push("Its full copy has them. The other fonts Rabbit can cut down are cut to the text as well.");
	if (!gap.fallbacks.length && !gap.restorable)
		notes.push("No font in the videos or the font library has these characters. Add one to the library, then check again.");
	return `<div class="subfiles-font fontcheck-gap${chosen ? "" : " is-missing"}">
		<span class="subfiles-font-name" title="${escapeHtml(gap.samples.join("\n"))}">${escapeHtml(gap.font)} <span class="fontcheck-gap-script">has no ${escapeHtml(gap.script)}</span></span>
		<span class="subfiles-font-used" title="${escapeHtml(`${plural(gap.lines, "line")} in ${plural(gap.files, "video")}`)}">${plural(gap.lines, "line")}</span>
		<span class="fontcheck-fix">${gap.fallbacks.length || gap.restorable ? gapSelect(gap) : ""}</span>
		<small class="fontcheck-gap-detail">${escapeHtml(notes.join(" "))}${gap.samples[0] ? ` <span class="fontcheck-gap-sample">${escapeHtml(gap.samples[0])}</span>` : ""}</small>
	</div>`;
}

function unusedRow(family: FontCheckUnused): string {
	const total = result?.files.length ?? 0;
	const chosen = removals.has(family.key);
	return `<div class="subfiles-font fontcheck-unused${chosen ? " is-chosen" : ""}">
		<span class="subfiles-font-name">${escapeHtml(family.family)}</span>
		<span class="subfiles-font-used">${family.files === total ? "every video" : plural(family.files, "video")}</span>
		<span class="fontcheck-unused-size">${size(family.size)}</span>
		<span class="subfiles-font-actions">
			<label class="toggle-label"><input type="checkbox" data-fontcheck-remove="${escapeHtml(family.key)}" ${chosen ? "checked" : ""} ${queueing ? "disabled" : ""} />&nbsp;Remove</label>
		</span>
	</div>`;
}

function unusedHtml(): string {
	const unused = result?.unused ?? [];
	if (!unused.length) return "";
	const all = unused.every((family) => removals.has(family.key));
	const total = unused.reduce((sum, family) => sum + family.size, 0);
	return `<h3 class="fontcheck-section">Fonts no subtitle uses</h3>
		<p class="fontcheck-note">No line of these videos draws text in these fonts, so they only take space. A family stays whole while any of its faces is used. Removing them changes the videos in place without a remux, unless another fix remuxes them anyway. A font another fix points text at stays in that video.</p>
		<div class="fontcheck-bulk">
			<button class="btn btn-ghost btn-sm" type="button" data-fontcheck-remove-all ${queueing ? "disabled" : ""}>${all ? "Keep all" : `Remove all (${size(total)})`}</button>
		</div>
		<div class="subfiles-font-list">${unused.map(unusedRow).join("")}</div>`;
}

function gapsHtml(): string {
	const gaps = result?.gaps ?? [];
	if (!gaps.length) return "";
	return `<h3 class="fontcheck-section">Fonts that lack characters</h3>
		<p class="subfiles-font-warning">These fonts are attached, but the subtitles draw text in them they have no letters for. Players then pick some other font on their own, or show empty boxes or nothing. TVs, phones and web players often do. Drawing that text in a font that has the letters rewrites the font names of only those lines and remuxes the video. The rest of each line keeps its font, position and look.</p>
		<div class="subfiles-font-list">${gaps.map(gapRow).join("")}</div>`;
}

const previewFamily = (id: string) => `fontcheck-preview-${id}`;

/** Loads the fonts the previews on the page draw in, each once. */
function loadPreviews(): void {
	if (!scanId) return;
	const scan = scanId;
	for (const el of byId("fontcheck-results").querySelectorAll<HTMLElement>("[data-fontcheck-preview]")) {
		const id = el.dataset.fontcheckPreview!;
		const key = `${scan}/${id}`;
		if (previewFonts.has(key)) continue;
		previewFonts.set(
			key,
			fetchFontCheckFont(scan, id)
				.then(async (data) => {
					const face = new FontFace(previewFamily(id), data);
					await face.load();
					document.fonts.add(face);
				})
				.catch(() => {
					/* the preview stays in the page's font */
				}),
		);
	}
}

function previewHtml(label: string, id: string | undefined, text: string): string {
	if (!id) return "";
	return `<div class="fontcheck-preview"><span class="fontcheck-preview-label">${escapeHtml(label)}</span><span class="fontcheck-preview-text" data-fontcheck-preview="${escapeHtml(id)}" style="font-family: '${previewFamily(id)}', var(--font-body)">${escapeHtml(text)}</span></div>`;
}

function episodesHtml(font: FontCheckFont): string {
	const rows = (result?.files ?? []).flatMap((file) => {
		const carried = file.fonts?.find((f) => f.key === font.key);
		if (!carried) return [];
		const tracks = carried.tracks.map((t) => `${trackLabel(file, t.id)} ${plural(t.lines, "line")}`).join(", ") || "No line uses it";
		const titles = carried.tracks.map((t) => file.tracks.find((track) => track.id === t.id)?.title).filter(Boolean);
		return [
			`<li><span class="fontcheck-episode-name" title="${escapeHtml(file.path)}">${escapeHtml(file.fileName)}</span><span class="fontcheck-episode-size">${size(carried.size)}</span><span title="${escapeHtml(titles.join("\n"))}">${escapeHtml(tracks)}</span></li>`,
		];
	});
	return `<details class="fontcheck-episodes"${openEpisodes.has(font.key) ? " open" : ""}><summary data-fontcheck-episodes="${escapeHtml(font.key)}">${plural(rows.length, "video")}</summary><ul>${rows.join("")}</ul></details>`;
}

function replaceSelect(font: FontCheckFont, lang: FontCheckFontLanguage): string {
	const chosen = replacements.get(replacementKey(font, lang.language)) ?? "";
	const total = result?.files.length ?? 0;
	// Counted over the videos with lines of this language in the font.
	const using = lang.files;
	const fitsAll = using === 1 ? "fits the video" : using === total ? "fits every video" : `fits all ${using} videos`;
	const option = (r: FontCheckFontLanguage["replacements"][number]) =>
		`<option value="${escapeHtml(r.family)}"${normalize(r.family) === normalize(chosen) ? " selected" : ""}>Use ${escapeHtml(r.family)} (${
			r.library ? `attached, +${size(r.library.size)}, ` : ""
		}${r.files === using ? fitsAll : `fits ${r.files} of ${using} videos`})</option>`;
	const group = (label: string, list: FontCheckFontLanguage["replacements"]) =>
		list.length ? `<optgroup label="${escapeHtml(label)}">${list.map(option).join("")}</optgroup>` : "";
	return `<select class="select-input" data-fontcheck-replace="${escapeHtml(replacementKey(font, lang.language))}" ${queueing ? "disabled" : ""}>
		<option value="">Keep ${escapeHtml(font.family)}</option>
		${group(
			"Already in the videos, no extra size",
			lang.replacements.filter((r) => !r.library),
		)}
		${group(
			"From the font library",
			lang.replacements.filter((r) => r.library),
		)}
	</select>`;
}

/** The lines of one language in a font, with the font to draw them in instead. */
function languageRow(font: FontCheckFont, lang: FontCheckFontLanguage): string {
	const chosen = replacements.get(replacementKey(font, lang.language));
	const replacement = chosen ? lang.replacements.find((r) => normalize(r.family) === normalize(chosen)) : undefined;
	const sample = lang.samples.slice(0, 2).join("  /  ") || font.family;
	const fix = font.rabbit
		? ""
		: lang.replacements.length
			? replaceSelect(font, lang)
			: '<small class="fontcheck-family-note">No other font has every letter these lines use</small>';
	return `<div class="fontcheck-language">
		<span class="fontcheck-language-name">${escapeHtml(lang.language)} subtitles, ${plural(lang.lines, "line")}${lang.files === font.files ? "" : ` in ${plural(lang.files, "video")}`}</span>
		<span class="fontcheck-fix">${fix}</span>
		${previewHtml("Now", font.preview, sample)}
		${replacement ? previewHtml(replacement.family, replacement.preview, sample) : ""}
	</div>`;
}

function familyRow(font: FontCheckFont): string {
	const files = result?.files ?? [];
	const chosen = font.languages.some((lang) => replacements.has(replacementKey(font, lang.language)));
	const where = font.files === files.length ? "every video" : plural(font.files, "video");
	const note = font.rabbit
		? '<small class="fontcheck-family-note">Made by Rabbit from the font group</small>'
		: !font.lines
			? '<small class="fontcheck-family-note">Unused, it can be removed above</small>'
			: "";
	return `<div class="subfiles-font fontcheck-family${chosen ? " is-chosen" : ""}">
		<span class="subfiles-font-name" title="${escapeHtml(font.family)}">${escapeHtml(font.family)}</span>
		<span class="fontcheck-unused-size" title="${escapeHtml(`${size(font.size)} in ${where}`)}">${size(font.size)}</span>
		<span class="fontcheck-fix">${note}</span>
		<span class="subfiles-font-used fontcheck-family-where">${escapeHtml(where)}</span>
		${font.languages.map((lang) => languageRow(font, lang)).join("")}
		${font.lines ? "" : previewHtml("Now", font.preview, font.family)}
		${episodesHtml(font)}
	</div>`;
}

function familiesHtml(): string {
	const fonts = result?.fonts ?? [];
	if (!fonts.length) return "";
	return `<h3 class="fontcheck-section">Fonts in the videos</h3>
		<p class="fontcheck-note">Every font attached to the videos, the largest first, with the subtitles that draw text in it. Each preview is text the subtitles draw in that font. Each language that draws text in a font can be moved to another font that has every letter its lines use, so a font two languages share can be swapped in one of them alone. A font no language draws in anymore is removed from the videos. Both remux them.</p>
		<div class="subfiles-font-list">${fonts.map(familyRow).join("")}</div>`;
}

function renderResults(): void {
	const container = byId("fontcheck-results");
	if (!result) {
		container.innerHTML = "";
		byId("fontcheck-summary").textContent = "";
		renderQueueButton();
		return;
	}
	const unreadable = result.files.filter((file) => file.error);
	const lacking = result.files.filter((file) => file.missing.length);
	const gaps = result.gaps ?? [];
	const parts: { text: string; className?: string }[] = [
		{ text: plural(result.files.length, "video") },
		result.missing.length
			? { text: `${plural(result.missing.length, "font")} missing in ${plural(lacking.length, "video")}`, className: "has-outliers" }
			: { text: "No fonts missing", className: "all-matching" },
	];
	const unused = result.unused ?? [];
	if (gaps.length) {
		const fonts = new Set(gaps.map((gap) => normalize(gap.font))).size;
		parts.push({ text: `${plural(fonts, "font")} lack${fonts === 1 ? "s" : ""} characters`, className: "has-outliers" });
	}
	if (unused.length) parts.push({ text: `${plural(unused.length, "unused font")}, ${size(unused.reduce((sum, family) => sum + family.size, 0))}` });
	const fonts = result.fonts ?? [];
	if (fonts.length) parts.push({ text: `${plural(fonts.length, "font")} attached, ${size(fonts.reduce((sum, font) => sum + font.size, 0))}` });
	if (unreadable.length) parts.push({ text: `${unreadable.length} could not be read` });
	byId("fontcheck-summary").innerHTML = parts.map((part) => `<span class="${part.className ?? ""}">${escapeHtml(part.text)}</span>`).join("");
	const { unreachable } = reach();
	const bulkTargets = mapTargets("");
	const anyTarget = bulkTargets.carried.length + bulkTargets.library.length + bulkTargets.uploaded.length > 0;
	container.innerHTML = `${
		result.missing.length
			? `<p class="subfiles-font-warning">Players draw text whose font the video does not carry in another font, so signs, songs and styled lines lose their look. Upload the font, attach it from the font library, or point the subtitles at another font. A font the videos already carry adds no size. A library or uploaded font is attached to every video that lacks it. An uploaded font with another name is renamed to the missing one. Pointing at another font rewrites the font names in the subtitles and remuxes the video. A font attached alone needs no remux.</p>
			<div class="fontcheck-bulk">
				<label>Every font left missing
					<select class="select-input" id="fontcheck-bulk-target" ${queueing ? "disabled" : ""}>${
						bulkTargets.carried.length ? `<option value="${CLOSEST}">Use the closest font the videos carry</option>` : ""
					}${targetOptions(bulkTargets, (family) => family)}</select>
				</label>
				<button class="btn btn-ghost btn-sm" type="button" data-fontcheck-bulk ${queueing || !anyTarget ? "disabled" : ""}>Apply</button>
				<label class="btn btn-ghost btn-sm${queueing || addingToLibrary ? " is-disabled" : ""}" title="Store font files in the font library, where every Font Check can attach them">${addingToLibrary ? "Adding..." : "Add to library..."}<input type="file" accept=".ttf,.otf,.ttc,.otc" multiple data-fontcheck-library hidden ${queueing || addingToLibrary ? "disabled" : ""}></label>
			</div>
			<div class="subfiles-font-list">${result.missing.map(fontRow).join("")}</div>`
			: gaps.length || unused.length
				? ""
				: '<div class="repair-audit-match">Every font the subtitles use is attached to its video and has every character they draw in it.</div>'
	}
	${gapsHtml()}
	${unusedHtml()}
	${familiesHtml()}
	${unreachable ? `<div class="repair-pair-warning">${plural(unreachable, "video")} lack${unreachable === 1 ? "s" : ""} the font chosen for a fix, so ${unreachable === 1 ? "it stays" : "they stay"} as ${unreachable === 1 ? "it is" : "they are"} for that font.</div>` : ""}
	${unreadable.length ? `<details class="fontcheck-unreadable"><summary>${plural(unreadable.length, "video")} could not be read</summary><ul>${unreadable.map((file) => `<li><strong>${escapeHtml(file.fileName)}</strong> ${escapeHtml(file.error)}</li>`).join("")}</ul></details>` : ""}`;
	renderQueueButton();
	loadPreviews();
}

function renderQueueButton(): void {
	const { files } = reach();
	const button = buttonById("fontcheck-queue-btn");
	button.textContent = queueing ? "Queueing..." : files ? `Fix ${plural(files, "video")}` : "Fix fonts";
	button.disabled = queueing || !files;
}

function render(): void {
	renderFolder();
	renderProgress();
	renderResults();
}

function stopPolling(): void {
	if (pollTimer) clearTimeout(pollTimer);
	pollTimer = null;
}

async function poll(): Promise<void> {
	if (!scanId) return;
	try {
		progress = await fetchFontCheck(scanId);
		if (progress.result && progress.result !== result) adoptResult(progress.result);
		if (progress.error) setError(progress.error);
	} catch (error) {
		progress = null;
		setError(errorMessage(error));
	}
	render();
	if (scanning()) pollTimer = setTimeout(() => void poll(), 800);
}

/**
 * A new result, with every gap set to its best fix that adds no font: the
 * characters Rabbit cut out given back, or else a font every video carries
 * that leaves nothing undrawn on the lines. A library font adds size to every
 * video, and a font that leaves characters undrawn trades one problem for
 * another, so those are left for a person to choose.
 */
function adoptResult(next: FontCheckResult): void {
	const first = !result;
	result = next;
	if (!first) return;
	gapFixes.clear();
	for (const gap of next.gaps ?? []) {
		const carried = gap.fallbacks.find((f) => !f.library && !f.left && f.files === gap.files);
		if (gap.restorable === gap.files) gapFixes.set(gap.key, RESTORE);
		else if (carried) gapFixes.set(gap.key, carried.family);
	}
}

function reset(): void {
	stopPolling();
	if (scanning() && scanId) void cancelFontCheck(scanId).catch(() => {});
	scanId = "";
	progress = null;
	result = null;
	uploads.clear();
	fixes.clear();
	gapFixes.clear();
	removals.clear();
	replacements.clear();
	openEpisodes.clear();
}

export function openFontCheck(): void {
	setError("");
	render();
	void loadLibrary().then(renderResults);
	byId("fontcheck-modal").style.display = "";
	if (scanning()) void poll();
}

export function closeFontCheck(): void {
	stopPolling();
	byId("fontcheck-modal").style.display = "none";
}

export function closeFontCheckIfOutside(event: MouseEvent): void {
	if (event.target === byId("fontcheck-modal")) closeFontCheck();
}

export function pickFontCheckFolder(): void {
	openRepairFolderPicker((path) => {
		reset();
		folder = path;
		videos = [];
		setError("");
		render();
	}, "Choose the folder to check");
}

/** One video, a few, or every video of a folder, chosen in the picker. */
export function pickFontCheckVideos(): void {
	openMkvVideosPicker(videos, "Choose videos to check", (paths) => {
		reset();
		videos = paths;
		folder = "";
		setError("");
		render();
	});
}

export async function toggleFontCheckScan(): Promise<void> {
	if (scanning()) {
		const id = scanId;
		reset();
		render();
		await cancelFontCheck(id).catch(() => {});
		return;
	}
	if (!folder && !videos.length) return;
	reset();
	setError("");
	try {
		progress = await startFontCheck(folder ? { folder, recursive: inputById("fontcheck-recursive").checked } : { targets: videos, recursive: false });
		scanId = progress.id;
		render();
		void poll();
	} catch (error) {
		setError(errorMessage(error));
		render();
	}
}

async function addToLibrary(files: File[]): Promise<void> {
	setError("");
	addingToLibrary = true;
	renderResults();
	const failed: string[] = [];
	for (const file of files) {
		try {
			await uploadLibraryFont(file);
		} catch (error) {
			failed.push(errorMessage(error));
		}
	}
	await loadLibrary();
	addingToLibrary = false;
	if (failed.length) setError(failed.join(" "));
	renderResults();
}

async function upload(key: string, file: File): Promise<void> {
	const font = result?.missing.find((m) => m.key === key);
	if (!font) return;
	setError("");
	try {
		uploads.set(key, await uploadSubtitleFont(file, font.name));
		fixes.set(key, { kind: "upload" });
	} catch (error) {
		setError(errorMessage(error));
	}
	renderResults();
}

export function handleFontCheckChange(event: Event): void {
	const target = event.target;
	if (queueing) return;
	if (target instanceof HTMLInputElement && target.dataset.fontcheckRemove !== undefined) {
		if (target.checked) removals.add(target.dataset.fontcheckRemove);
		else removals.delete(target.dataset.fontcheckRemove);
		renderResults();
	} else if (target instanceof HTMLSelectElement && target.dataset.fontcheckReplace !== undefined) {
		if (target.value) replacements.set(target.dataset.fontcheckReplace, target.value);
		else replacements.delete(target.dataset.fontcheckReplace);
		renderResults();
	} else if (target instanceof HTMLSelectElement && target.dataset.fontcheckGap !== undefined) {
		if (target.value) gapFixes.set(target.dataset.fontcheckGap, target.value);
		else gapFixes.delete(target.dataset.fontcheckGap);
		renderResults();
	} else if (target instanceof HTMLSelectElement && target.dataset.fontcheckFix !== undefined) {
		const key = target.dataset.fontcheckFix;
		if (!target.value) fixes.delete(key);
		else if (target.value === "upload") fixes.set(key, { kind: "upload" });
		else if (target.value.startsWith("library:")) fixes.set(key, { kind: "library", family: target.value.slice(8) });
		else fixes.set(key, { kind: "map", to: target.value.slice(4) });
		renderResults();
	} else if (target instanceof HTMLInputElement && target.dataset.fontcheckLibrary !== undefined && target.files?.length) {
		if (!addingToLibrary) void addToLibrary([...target.files]);
	} else if (target instanceof HTMLInputElement && target.dataset.fontcheckUpload !== undefined && target.files?.[0]) {
		void upload(target.dataset.fontcheckUpload, target.files[0]);
	}
}

export function handleFontCheckClick(event: MouseEvent): void {
	// The list of videos stays open when the results are drawn again.
	const episodes = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-fontcheck-episodes]") : null;
	if (episodes) {
		const key = episodes.dataset.fontcheckEpisodes!;
		if (openEpisodes.has(key)) openEpisodes.delete(key);
		else openEpisodes.add(key);
		return;
	}
	const removeAll = event.target instanceof Element ? event.target.closest("[data-fontcheck-remove-all]") : null;
	if (removeAll && !queueing && result) {
		const unused = result.unused ?? [];
		const all = unused.every((family) => removals.has(family.key));
		removals.clear();
		if (!all) for (const family of unused) removals.add(family.key);
		renderResults();
		return;
	}
	const bulk = event.target instanceof Element ? event.target.closest("[data-fontcheck-bulk]") : null;
	if (!bulk || queueing || !result) return;
	const to = (byId("fontcheck-bulk-target") as HTMLSelectElement).value;
	if (!to) return;
	for (const font of result.missing) {
		if (fixes.has(font.key)) continue;
		const family = to === CLOSEST ? font.closest : to;
		if (family && normalize(family) !== font.key) fixes.set(font.key, { kind: "map", to: family });
	}
	renderResults();
}

export async function queueFontCheckFixes(): Promise<void> {
	if (!result || !scanId || queueing) return;
	const chosen = [...fixes.entries()];
	const request = {
		scanId,
		uploads: chosen.filter(([, fix]) => fix.kind === "upload").map(([key]) => ({ key, path: uploads.get(key)!.path })),
		maps: chosen.flatMap(([key, fix]) => (fix.kind === "map" ? [{ key, to: fix.to }] : [])),
		library: chosen.flatMap(([key, fix]) => (fix.kind === "library" ? [{ key, family: fix.family }] : [])),
		fallbacks: [...gapFixes].map(([key, to]) => ({ key, to })),
		remove: [...removals],
		replace: [...replacements].map(([key, to]) => ({ key: key.split("\n")[0]!, language: key.split("\n")[1]!, to })),
		replaceTarget: (byId("fontcheck-save-mode") as HTMLSelectElement).value === "existing",
	};
	// An upload a mapping points at travels with it.
	for (const map of request.maps) {
		const upload = [...uploads.entries()].find(([, font]) => normalize(font.family) === normalize(map.to));
		if (upload && !request.uploads.some((u) => u.key === upload[0])) request.uploads.push({ key: upload[0], path: upload[1].path });
	}
	setError("");
	queueing = true;
	render();
	try {
		const queued = await createFontCheckJobs(request);
		const note = queued.unreachable.length
			? ` ${plural(queued.unreachable.length, "video")} kept a missing font, as it lacks the font that was chosen instead.`
			: "";
		byId("fontcheck-summary").textContent =
			`Queued ${queued.jobIds.length} font fix${queued.jobIds.length === 1 ? "" : "es"}. Follow their progress in the job list, then check the fonts again.${note}`;
		result = null;
		fixes.clear();
		uploads.clear();
		gapFixes.clear();
		removals.clear();
		replacements.clear();
		void update().catch(() => {});
	} catch (error) {
		setError(errorMessage(error));
	} finally {
		queueing = false;
		renderFolder();
		renderProgress();
		if (result) renderResults();
		else {
			byId("fontcheck-results").innerHTML = "";
			renderQueueButton();
		}
	}
}
