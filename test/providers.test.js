import { afterEach, describe, expect, test } from "bun:test";
import { childUrl, firstPlayable, orderProviderTasks, probeStream, scrapeAll } from "../src/providers.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("provider stream checks", () => {
  test("orders VidFast, VidLink and Lookmovie before fallbacks without changing ranking", () => {
    const tasks = [
      { id: "other", name: "Other" },
      { id: "lookmovie", name: "Lookmovie" },
      { id: "vidlink", name: "VidLink" },
      { id: "vidfast", name: "VidFast" },
    ];
    expect(orderProviderTasks(tasks).map((task) => task.id)).toEqual([
      "vidfast",
      "vidlink",
      "lookmovie",
      "other",
    ]);
  });

  test("carries signed same-host query parameters to relative HLS children", () => {
    expect(
      childUrl("variants/2160.m3u8", "https://media.example/master.m3u8?token=a&signature=b"),
    ).toBe("https://media.example/variants/2160.m3u8?token=a&signature=b");
  });

  test("tries another HLS variant when the advertised 4K child is dead", async () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=18000000,AVERAGE-BANDWIDTH=15000000,RESOLUTION=3840x2160
4k.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6500000,AVERAGE-BANDWIDTH=5000000,RESOLUTION=1920x1080
1080.m3u8`;
    const media = "#EXTM3U\n#EXTINF:6,\nseg.ts\n#EXT-X-ENDLIST";
    const requested = [];

    globalThis.fetch = async (url) => {
      const pathname = new URL(url).pathname;
      requested.push(pathname);
      if (pathname.endsWith("master.m3u8")) {
        return new Response(master, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      }
      if (pathname.endsWith("4k.m3u8")) return new Response("not found", { status: 404 });
      if (pathname.endsWith("1080.m3u8")) {
        return new Response(media, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      }
      if (pathname.endsWith("seg.ts")) {
        return new Response(new Uint8Array(2048).fill(0x47), { status: 200, headers: { "content-type": "video/mp2t" } });
      }
      return new Response("missing", { status: 404 });
    };

    const stream = { url: "https://media.example/master.m3u8", type: "hls", providerName: "Test HLS" };
    const status = await probeStream(stream);
    expect(status).toBe("Verified");
    expect(stream.verifiedQuality).toBe("1080p");
    expect(stream.verifiedBandwidth).toBe(5000000);
    expect(stream.hlsVerifiedVariantUrl).toBe("https://media.example/1080.m3u8");
    expect(stream.hlsDurationSeconds).toBe(6);
    expect(requested).toContain("/4k.m3u8");
    expect(requested).toContain("/1080.m3u8");
  });

  test("does not treat a live HLS window as the full file duration", async () => {
    globalThis.fetch = async (url) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("live.m3u8")) {
        return new Response(`#EXTM3U
#EXTINF:6,
live-segment.ts`, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      return new Response(new Uint8Array(2048).fill(0x47), { status: 200 });
    };

    const stream = { url: "https://media.example/live.m3u8", type: "hls" };
    expect(await probeStream(stream)).toBe("Verified");
    expect(stream.hlsDurationSeconds).toBeUndefined();
  });

  test("recognizes MP4 segments mislabeled as images and rejects actual images", async () => {
    const mp4 = Buffer.alloc(2048);
    mp4.writeUInt32BE(24);
    mp4.write("styp", 4);
    const png = Buffer.alloc(2048);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    globalThis.fetch = async (url) => url.endsWith(".m3u8")
      ? new Response("#EXTM3U\n#EXTINF:6,\nsegment")
      : new Response(url.includes("/mp4/") ? mp4 : png, { headers: { "content-type": "image/png" } });

    expect(await probeStream({ url: "https://media.example/mp4/media.m3u8", type: "hls" })).toBe("Verified");
    expect(await probeStream({ url: "https://media.example/png/media.m3u8", type: "hls" })).toBe("Unverified");
  });

  test("retains transiently unavailable streams as unverified instead of dropping them", async () => {
    globalThis.fetch = async () => {
      throw new Error("temporary network timeout");
    };
    const stream = { url: "https://media.example/video.m3u8", type: "hls" };
    expect(await probeStream(stream)).toBe("Unverified");
    expect(stream.availabilityStatus).toBe("Unverified");
  });

  test("tries the next VidFast-family extractor after a dead mirror and publishes candidates early", async () => {
    const events = [];
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=24000000,RESOLUTION=3840x2160
2160.m3u8`;
    const media = `#EXTM3U
#EXTINF:6,
seg.ts
#EXT-X-ENDLIST`;
    globalThis.fetch = async (url) => {
      const pathname = new URL(url).pathname;
      events.push(`fetch:${pathname}`);
      if (pathname.endsWith("dead.mp4")) return new Response("gone", { status: 404 });
      if (pathname.endsWith("master.m3u8")) {
        return new Response(master, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      }
      if (pathname.endsWith("2160.m3u8")) {
        return new Response(media, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
      }
      if (pathname.endsWith("seg.ts")) return new Response(new Uint8Array(2048).fill(0x47), { status: 200 });
      return new Response("missing", { status: 404 });
    };

    const extract = firstPlayable(
      async () => [{ url: "https://media.example/dead.mp4", type: "file", providerName: "VidFast" }],
      async () => [{ url: "https://media.example/master.m3u8", type: "hls", providerName: "VidCore" }],
    );
    const published = [];
    const result = await extract("movie", "42", undefined, undefined, (streams, replace) => {
      events.push(`publish:${streams.map((stream) => stream.url).join(",")}:${Boolean(replace)}`);
      published.push(streams);
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      providerName: "VidCore",
      availabilityStatus: "Verified",
      verifiedQuality: "2160p",
    });
    expect(published[0][0].url).toBe("https://media.example/dead.mp4");
    expect(events.indexOf("publish:https://media.example/dead.mp4:false")).toBeLessThan(
      events.indexOf("fetch:/dead.mp4"),
    );
    expect(published.at(-1).map((stream) => stream.url)).toEqual([
      "https://media.example/master.m3u8",
    ]);
    expect(events).toContain("fetch:/master.m3u8");
  });

  test("scrapeAll preserves availability reported by progressive provider callbacks", async () => {
    const task = {
      id: "progressive",
      extract: async (_type, _id, _season, _episode, publish) => {
        const streams = [{
          url: "https://media.example/verified.mp4",
          type: "file",
          availabilityStatus: "Verified",
        }];
        publish(streams, true);
        return streams;
      },
    };

    const result = await scrapeAll("movie", "42", undefined, undefined, [task]);
    expect(result).toHaveLength(1);
    expect(result[0].availabilityStatus).toBe("Verified");
    expect(result[0].url).toBe("https://media.example/verified.mp4");
  });
});
