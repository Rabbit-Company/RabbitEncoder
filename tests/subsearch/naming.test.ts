import { describe, expect, it } from "bun:test";
import {
	candidateCredit,
	cleanPreferredSources,
	downloadedLanguageTag,
	downloadedTrackName,
	preferredSourceRank,
	sceneGroup,
} from "../../src/subsearch/naming";
import { otherEpisode, releaseEpisode } from "../../src/subsearch/score";

describe("downloaded subtitle track names", () => {
	it("credit the source or group in the release name, as native tracks do", () => {
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.DUBTITLE.CR-WEB-DL", "malse")).toBe("Full Dubtitles [CR]");
		expect(downloadedTrackName("full", "[ExampleSubs] Ore dake Level Up na Ken 01 (BDRip 1920x1080 x264 FLAC)", "os-auto")).toBe(
			"Full Subtitles [ExampleSubs]",
		);
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.2024.2160p.IQ.WEB-DL.H265.DDP2.0-GroupBeta.en", "os-auto")).toBe("Full Subtitles [GroupBeta]");
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.1080p.CR.WEB-DL.DUAL.AAC2.0.H.264-GroupGamma", "Anonymous")).toBe("Full Subtitles [CR]");
		expect(downloadedTrackName("sdh", "Solo.Leveling.S01E01.JAPANESE.WEBRip.NF", "tedi")).toBe("SDH [NF]");
	});

	it("fall back to the uploader, then to OpenSubtitles", () => {
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.WEBRip", "tedi")).toBe("Full Subtitles [tedi]");
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.WEB-DL", "Anonymous")).toBe("Full Subtitles [OpenSubtitles]");
		expect(downloadedTrackName("full", "", "os-auto", "Movie.2020.1080p.BluRay.x264-GROUPA.srt")).toBe("Full Subtitles [GROUPA]");
	});

	it("does not take tag halves or languages for a group", () => {
		expect(sceneGroup("Show.S01E01.1080p.WEB-DL")).toBeNull();
		expect(sceneGroup("Show.S01E01.x264-GROUP.eng.forced")).toBe("GROUP");
		expect(sceneGroup("Show S01E01")).toBeNull();
		for (const resolution of ["480p", "720p", "1080p", "2160p", "1080i"]) {
			expect(sceneGroup(`Show-${resolution}`)).toBeNull();
			expect(downloadedTrackName("full", `Show [${resolution}]`, "os-auto")).toBe("Full Subtitles [OpenSubtitles]");
			expect(downloadedTrackName("full", `Show (${resolution})`, "realUploader")).toBe("Full Subtitles [realUploader]");
		}
		expect(downloadedTrackName("full", "Mashle-01[480p]-Mock-raws", "os-auto")).toBe("Full Subtitles [Mock-raws]");
		expect(downloadedTrackName("full", "Show [1080p] [RealGroup]", "os-auto")).toBe("Full Subtitles [RealGroup]");
	});

	it("uses the credited translator before release metadata and uploader", () => {
		expect(candidateCredit("Mashle-01[480p]-Mock-raws", "Uploader", "", "opensubtitles", "Translator One & Translator Two")).toBe(
			"Translator One & Translator Two",
		);
		expect(downloadedTrackName("full", "Show.S01E01.CR.WEB-DL", "Uploader", "", undefined, "opensubtitles", "Translator")).toBe("Full Subtitles [Translator]");
		expect(downloadedTrackName("full", "Show.S01E01.CR.WEB-DL", "Uploader", "", "Manual", "opensubtitles", "Translator")).toBe("Full Subtitles [Manual]");
		expect(candidateCredit("Show [1080p]", "Uploader", "", "opensubtitles", "Anonymous")).toBe("Uploader");
	});

	it("use a credit entered by hand over the one read from the names", () => {
		expect(candidateCredit("Solo.Leveling.S01E01.WEBRip", "tedi")).toBe("tedi");
		expect(candidateCredit("", "Anonymous", "Solo.Leveling.S01E01.NF.srt")).toBe("NF");
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.DUBTITLE.WEBRip", "tedi", "", "SubsHop")).toBe("Full Dubtitles [SubsHop]");
		expect(downloadedTrackName("full", "Solo.Leveling.S01E01.WEBRip", "tedi", "", "  ")).toBe("Full Subtitles [tedi]");
	});
});

describe("downloaded subtitle language tags", () => {
	it("name the Chinese script, as native tracks do", () => {
		expect(downloadedLanguageTag("chi")).toBe("zh-Hans");
		expect(downloadedLanguageTag("zh-hant")).toBe("zh-Hant");
		expect(downloadedLanguageTag("pt-br")).toBe("pt-BR");
		expect(downloadedLanguageTag("slv")).toBe("sl");
	});
});

describe("preferred sources", () => {
	const rank = (release: string, preferred: string[]) => preferredSourceRank(release, "os-auto", "", preferred);

	it("matches streaming sources by any of their names, in list order", () => {
		expect(rank("[Crunchyroll] Ore dake Level Up na Ken - 07", ["CR", "NF"])).toBe(0);
		expect(rank("Solo.Leveling.S01E07.JAPANESE.WEBRip.NF", ["CR", "NF"])).toBe(1);
		expect(rank("Solo.Leveling.S01E07.JAPANESE.WEBRip.Netflix", ["Crunchyroll", "netflix"])).toBe(1);
		expect(rank("Solo.Leveling.S01E07.1080p.BluRay-GROUP", ["CR", "NF"])).toBe(2);
	});

	it("matches groups named anywhere in the release name", () => {
		expect(rank("[GroupEpsilon] Solo Leveling - 07 [CR]", ["groupepsilon"])).toBe(0);
		expect(rank("[Fable-raws] Solo Leveling - 07 [1080p]", ["NF", "Fable-raws"])).toBe(1);
		expect(rank("[GroupDelta] Solo Leveling - 07", ["GroupEpsilon"])).toBe(1);
	});

	it("cleans typed lists", () => {
		expect(cleanPreferredSources([" CR ", "", "NF", "CR", 3])).toEqual(["CR", "NF"]);
		expect(cleanPreferredSources("CR")).toEqual([]);
	});
});

describe("episode numbers in release names", () => {
	it("reads the common forms", () => {
		expect(releaseEpisode("Ore dake Level Up na Ken - 07.5 [Crunchyroll]")).toEqual({ episode: 7.5 });
		expect(releaseEpisode("[GroupEpsilon] Solo Leveling - 07 [CR]")).toEqual({ episode: 7 });
		expect(releaseEpisode("Mashle - 01.[FableSubs.com]")).toEqual({ episode: 1 });
		expect(releaseEpisode("Mashle 2nd Season - 01 [480p]-Mock-raws")).toEqual({ season: 2, episode: 1 });
		expect(releaseEpisode("Mashle Season 2 - 01")).toEqual({ season: 2, episode: 1 });
		expect(releaseEpisode("Solo.Leveling.S01E07.1080p.WEB")).toEqual({ season: 1, episode: 7 });
		expect(releaseEpisode("Solo Leveling Episode 7")).toEqual({ episode: 7 });
		expect(releaseEpisode("The.Matrix.1999.1080p.BluRay")).toBeNull();
	});

	it("tells another episode or season from the video's", () => {
		expect(otherEpisode("Mashle - 01.[FableSubs.com]", 1, 1)).toBe(false);
		expect(otherEpisode("Mashle 2nd Season - 01 [480p]-Mock-raws", 1, 1)).toBe(true);
		expect(otherEpisode("Mashle 2nd Season [480p]-Mock-raws", 1, 1)).toBe(true);
		expect(otherEpisode("Ore dake Level Up na Ken - 07.5 [Crunchyroll]", 1, 7)).toBe(true);
		expect(otherEpisode("[Crunchyroll] Ore dake Level Up na Ken - 07", 1, 7)).toBe(false);
		expect(otherEpisode("Solo.Leveling.S02E07.1080p", 1, 7)).toBe(true);
		expect(otherEpisode("Solo Leveling - 07 [CR]", undefined, 7)).toBe(false);
		expect(otherEpisode("Solo Leveling - 08", 1, undefined)).toBe(false);
	});
});
