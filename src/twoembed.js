// vidsrc.buzz 403s a Chrome User-Agent (embed, API and /_stream alike); Safari's passes.
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const BASE = "https://vidsrc.buzz";
const API = BASE + "/pl/api.php";
const MAX_MINTS = 4;

async function getJson(url) {
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(8000),
    });
    const data = await r.json();
    // "unavailable" is how the API says one server has nothing; anything else is worth knowing
    if (!r.ok && data?.error !== "unavailable") console.log("[twoembed] error: api", r.status, data?.error);
    return data;
  } catch (e) {
    console.log("[twoembed] error: api", e.message);
    return null;
  }
}

async function race(refs) {
  const d = await getJson(`${API}?a=race&refs=${encodeURIComponent(refs.join(","))}`);
  return d?.cands || [];
}

async function mint(ref, token) {
  const d = await getJson(`${API}?a=play&ref=${encodeURIComponent(ref)}&t=${encodeURIComponent(token)}`);
  return d?.url ? { ref, url: d.url, type: d.type } : null;
}

export async function twoembedExtract(type, tmdbId, season, episode) {
  try {
    const isTV = type !== "movie";
    const path = isTV ? `/embed/tv/${tmdbId}/${season}/${episode}` : `/embed/movie/${tmdbId}`;
    // embed pages only answer to what looks like an iframe load
    const resp = await fetch(BASE + path, {
      headers: { "User-Agent": UA, Referer: "https://www.2embed.cc/", "Sec-Fetch-Dest": "iframe" },
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) throw new Error("embed " + resp.status);
    const html = await resp.text();
    const m = html.match(/var Q = (\{.*?\});\n/s);
    if (!m) throw new Error("no config");
    const q = JSON.parse(m[1]);
    if (!q.t) throw new Error("no token");
    let servers = q.ssr?.servers;
    if (!servers?.length) {
      const d = await getJson(
        `${API}?a=sources&type=${q.type}&id=${encodeURIComponent(q.id)}&s=${q.s}&e=${q.e}&t=${encodeURIComponent(q.t)}`,
      );
      servers = d?.servers;
    }
    if (!servers?.length) throw new Error("no servers listed");

    // original-audio servers first, dubs (which carry a `lang`) after them
    const ordered = [...servers].sort((a, b) => /XPM/i.test(a.name) - /XPM/i.test(b.name) || !!a.lang - !!b.lang);
    const chunks = [];
    for (let i = 0; i < ordered.length; i += 6) chunks.push(ordered.slice(i, i + 6).map((s) => s.ref));
    const cands = (await Promise.all(chunks.map(race))).flat();

    const have = new Set(cands.map((c) => c.ref));
    const missing = ordered
      .filter((s) => !have.has(s.ref) && !/XPM/i.test(s.name))
      .slice(0, MAX_MINTS);
    const minted = await Promise.all(missing.map((s) => mint(s.ref, q.t)));

    const byRef = new Map([...cands, ...minted.filter(Boolean)].map((c) => [c.ref, c]));
    const seen = new Set();
    const results = [];
    for (const server of ordered) {
      const c = byRef.get(server.ref);
      if (!c?.url) continue;
      const url = new URL(c.url, BASE + "/").href;
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({
        url,
        type: c.type === "mp4" ? "file" : "hls",
        provider: "twoembed",
        providerName: server.lang ? `2Embed (${server.lang})` : "2Embed",
        headers: { "User-Agent": UA },
      });
    }
    if (!results.length) console.log(`[twoembed] error: none of ${servers.length} server(s) gave a stream`);
    return results;
  } catch (e) {
    console.log("[twoembed] error:", e.message);
    return [];
  }
}
