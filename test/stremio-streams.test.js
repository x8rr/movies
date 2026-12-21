import { afterEach, describe, expect, test } from "bun:test";
import {
  compareStreamQuality,
  isCompatibleStream,
  prepareStremioStreams,
} from "../src/stremio-streams.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("stream grading and ranking", () => {
  test("keeps more source types and grades low-quality/release labels instead of hiding them", async () => {
    for (const quality of ["480p", "360p", "CAM", "HD-TS", "Screener"]) {
      expect(isCompatibleStream({ quality, type: "hls" })).toBe(true);
    }
    expect(isCompatibleStream({ quality: "720p WEB-DL", type: "hls" })).toBe(true);

    const ranked = await prepareStremioStreams([
      { url: "https://media.example/cam.m3u8", type: "hls", quality: "1080p CAM", verifiedQuality: "1080p", availabilityStatus: "Verified", workingHlsVariants: [{ width: 1920, height: 1080, quality: "1080p" }] },
      { url: "https://media.example/clean.m3u8", type: "hls", quality: "1080p", verifiedQuality: "1080p", verifiedBandwidth: 8_000_000, availabilityStatus: "Verified", workingHlsVariants: [{ width: 1920, height: 1080, quality: "1080p" }] },
    ]);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].qualityGrade).toBe("Good");
    expect(ranked[1].qualityGrade).toBe("Bad");
  });

  test("keeps the Titan OS Dolby Vision rule unless an HDR10-compatible fallback is present", () => {
    expect(isCompatibleStream({ quality: "2160p DoVi", type: "hls" })).toBe(false);
    expect(isCompatibleStream({ quality: "2160p DV", hdr10Fallback: true, type: "hls" })).toBe(true);
    expect(isCompatibleStream({ quality: "2160p DV HDR10", type: "hls" })).toBe(true);
    expect(isCompatibleStream({ codecName: "dvh1.08.06", quality: "2160p", type: "hls" })).toBe(true);
  });

  test("ranks confirmed 4K, verified bitrate and VidFast ties sensibly", () => {
    const verified = (height, width, extra = {}) => ({
      quality: `${height}p`,
      verifiedQuality: `${height}p`,
      availabilityStatus: "Verified",
      workingHlsVariants: [{ width, height, quality: `${height}p` }],
      type: "hls",
      ...extra,
    });
    const fourK = verified(2160, 3840, { verifiedBandwidth: 15_000_000 });
    const highBitrate1080 = verified(1080, 1920, { verifiedBandwidth: 12_000_000 });
    const lowBitrate1080 = verified(1080, 1920, { verifiedBandwidth: 4_000_000 });
    const vidfast = verified(1080, 1920, { providerName: "VidFast Mirror A", verifiedBandwidth: 8_000_000 });
    const other = verified(1080, 1920, { providerName: "Other Mirror", verifiedBandwidth: 8_000_000 });

    expect(compareStreamQuality(fourK, highBitrate1080)).toBeLessThan(0);
    expect(compareStreamQuality(highBitrate1080, lowBitrate1080)).toBeLessThan(0);
    expect(compareStreamQuality(vidfast, other)).toBeLessThan(0);
  });

  test("confirmed fallback quality always beats preferred providers and lying labels", async () => {
    const preferred720 = {
      url: "https://media.example/preferred-720.m3u8",
      providerName: "VidFast",
      quality: "720p",
      verifiedQuality: "720p",
      verifiedBandwidth: 8_000_000,
      availabilityStatus: "Verified",
      workingHlsVariants: [{ width: 1280, height: 720, quality: "720p" }],
      type: "hls",
    };
    const fallback1080 = {
      url: "https://media.example/fallback-1080.m3u8",
      providerName: "Other server",
      quality: "720p",
      verifiedQuality: "1080p",
      verifiedBandwidth: 5_000_000,
      availabilityStatus: "Verified",
      workingHlsVariants: [{ width: 1920, height: 1080, quality: "1080p" }],
      type: "hls",
    };
    const lying4K = {
      url: "https://media.example/fake-4k.m3u8",
      providerName: "VidLink",
      quality: "2160p",
      availabilityStatus: "Unverified",
      hlsVariants: [{ width: 3840, height: 2160, quality: "2160p" }],
      type: "hls",
    };
    const decoded4K = {
      url: "https://media.example/decoded-4k.m3u8",
      providerName: "Another fallback",
      qualityEvidence: "decoded",
      decodedWidth: 3840,
      decodedHeight: 2160,
      availabilityStatus: "Verified",
      type: "hls",
    };

    expect(compareStreamQuality(fallback1080, preferred720)).toBeLessThan(0);
    expect(compareStreamQuality(fallback1080, lying4K)).toBeLessThan(0);
    expect(compareStreamQuality(decoded4K, fallback1080)).toBeLessThan(0);
    const ranked = await prepareStremioStreams([preferred720, lying4K, fallback1080, decoded4K]);
    expect(ranked.map((stream) => stream.url)).toEqual([
      decoded4K.url,
      fallback1080.url,
      preferred720.url,
      lying4K.url,
    ]);
    expect(ranked.at(-1)).toMatchObject({ confirmedHeight: 0, confirmedPixels: 0, quality: "Unmeasured" });
  });

  test("uses HEAD content lengths, retains small 4K candidates as Bad, and returns up to 32 results", async () => {
    globalThis.fetch = async (url, init) => {
      expect(init.method).toBe("HEAD");
      const path = new URL(url).pathname;
      const bytes = path.includes("tiny") ? 12 * 1024 * 1024 : 800 * 1024 * 1024;
      return new Response(null, { status: 200, headers: { "content-length": String(bytes) } });
    };

    const streams = [
      { url: "https://media.example/tiny.mp4", type: "file", quality: "4K HDR10", providerName: "Tiny UHD" },
      ...Array.from({ length: 40 }, (_, i) => ({
        url: `https://media.example/1080-${i}.mp4`,
        type: "file",
        quality: "1080p",
        providerName: `Source ${i}`,
      })),
    ];

    const result = await prepareStremioStreams(streams);
    expect(result).toHaveLength(32);
    expect(result[0].contentLength).toBe(800 * 1024 * 1024);
    expect(result.every((stream) => stream.url.includes("1080-"))).toBe(true);
  });
});
