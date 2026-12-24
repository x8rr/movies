const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BASE = "https://vidzen.fun";
// saturn has its own multi-audio upstream; mars fronts every upstream the other servers share
const SERVERS = ["saturn", "mars"];
const TIMEOUT = 9000;

async function get(url, referer) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Referer: referer },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) {
    r.body?.cancel();
    const e = new Error(`${new URL(url).pathname} ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.text();
}

export async function vidzenExtract(type, tmdbId, season, episode) {
  try {
    const isTV = type !== "movie";
    const page = BASE + (isTV ? `/tv/${tmdbId}/${season}/${episode}` : `/movie/${tmdbId}`);
    // the player page carries a short-lived token bound to this title
    const token = (await get(page, BASE + "/")).match(/apiToken\\":\\"([^"\\]+)/)?.[1];
    if (!token) throw new Error("no api token in player page");

    const lists = await Promise.all(
      SERVERS.map(async (server) => {
        const query = new URLSearchParams({ type: isTV ? "tv" : "movie", id: tmdbId, server, token });
        if (isTV) {
          query.set("season", season);
          query.set("episode", episode);
        }
        try {
          const { sources = [] } = JSON.parse(await get(`${BASE}/api/sources?${query}`, page));
          return sources.map((source) => ({ source, server }));
        } catch (e) {
          // 404 is how a server says it doesn't have the title
          if (e.status !== 404) console.log("[vidzen] error:", server, e.message);
          return [];
        }
      }),
    );

    const seen = new Set();
    const count = {};
    const results = [];
    for (const { source, server } of lists.flat()) {
      const { url, rawUrl, type: kind, dub } = source;
      // DASH sources are HEVC; the other dubs are not the original audio
      if (!url || kind === "dash" || (dub && !/^(english|original|ost|auto)$/i.test(dub))) continue;
      // servers repeat each other's upstreams, signed differently each time
      const upstream = new URL(rawUrl || url, BASE);
      const key = upstream.host + upstream.pathname;
      if (seen.has(key)) continue;
      seen.add(key);
      const n = (count[server] = (count[server] || 0) + 1);
      results.push({
        url: new URL(url, BASE).href,
        type: kind === "mp4" ? "file" : "hls",
        provider: "vidzen",
        providerName: `VidZen ${server[0].toUpperCase()}${server.slice(1)}${n > 1 ? ` ${n}` : ""}`,
        headers: { Referer: BASE + "/" },
      });
    }
    return results;
  } catch (e) {
    console.log("[vidzen] error:", e.message);
    return [];
  }
}
