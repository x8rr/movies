import { Router } from "express";
import { Readable } from "stream";
import { tmdb } from "../tmdb.js";
import { PROVIDERS, upstreamHeaders } from "../providers.js";
import { listPstream } from "../pstream.js";
import { recordDecodedStream, scrapeStreams } from "../stream-service.js";
import { rankStreams } from "../stremio-streams.js";
import { rewriteHlsPlaylist } from "../hls-proxy.js";

const router = Router();

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

router.get("/sources", (_req, res) => {
  res.json({
    custom: PROVIDERS.map(({ id, name }) => ({ id, name })),
    ...listPstream(),
  });
});

router.get("/search/:type", async (req, res) => {
  const { type } = req.params;
  const { query, page } = req.query;
  if (!query) return res.status(400).json({ error: "query required" });

  if (type === "multi") {
    res.json(await tmdb("/search/multi", { query, page }));
  } else {
    res.json(await tmdb(`/search/${type}`, { query, page }));
  }
});

router.get("/trending/:type/:window", async (req, res) => {
  const { type, window } = req.params;
  res.json(await tmdb(`/trending/${type}/${window}`, { page: req.query.page }));
});

router.get("/movie/:id", async (req, res) => {
  res.json(
    await tmdb(`/movie/${req.params.id}`, {
      append_to_response: "external_ids",
    }),
  );
});

router.get("/tv/:id", async (req, res) => {
  res.json(
    await tmdb(`/tv/${req.params.id}`, {
      append_to_response: "external_ids",
    }),
  );
});

router.get("/tv/:id/season/:season", async (req, res) => {
  res.json(await tmdb(`/tv/${req.params.id}/season/${req.params.season}`));
});

// Browser videoWidth/videoHeight is stronger than a provider's text label or
// playlist declaration. Only URLs already present in the discovery cache are accepted.
router.post("/stream/observation", (req, res) => {
  const stream = recordDecodedStream(req.body);
  if (!stream) return res.status(404).json({ error: "No cached stream matched these dimensions" });
  res.json({
    ok: true,
    observation: {
      url: stream.url,
      width: stream.decodedWidth,
      height: stream.decodedHeight,
      pixels: stream.decodedPixels,
      qualityEvidence: stream.qualityEvidence,
      decodedAt: stream.decodedAt,
    },
  });
});

router.get("/stream/movie/:tmdbId", async (req, res) => {
  try {
    const streams = await scrapeStreams("movie", req.params.tmdbId, undefined, undefined, { refresh: req.query.refresh === "1" });
    res.json({ streams: await rankStreams(streams, { verifiedOnly: true }) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/stream/tv/:tmdbId/:season/:episode", async (req, res) => {
  const { tmdbId, season, episode } = req.params;
  try {
    const streams = await scrapeStreams("tv", tmdbId, season, episode, { refresh: req.query.refresh === "1" });
    res.json({ streams: await rankStreams(streams, { verifiedOnly: true }) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const BLOCKED_HEADERS = new Set(["host", "content-length", "connection", "range"]);
const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges"];
const MAX_CHUNK = 8 * 1024 * 1024;

// A stream's `headers` are sent on every upstream request; a null value removes a
// default header instead (some CDNs reject any Referer at all).
function parseHeaders(raw, query = {}) {
  let parsed = {};
  if (raw) {
    try { parsed = { ...JSON.parse(raw) }; } catch { parsed = {}; }
  }
  // The site sends provider headers as h_<header-name> query parameters.
  // Retain JSON support for older clients; explicit h_ values take precedence.
  for (const [key, value] of Object.entries(query)) {
    if (key.startsWith("h_") && typeof value === "string") parsed[key.slice(2)] = value;
  }
  return Object.fromEntries(
    Object.entries(parsed).filter(
      ([k, v]) => (typeof v === "string" || v === null) && !BLOCKED_HEADERS.has(k.toLowerCase()),
    ),
  );
}

// Proxy endpoint — solves CORS for HLS streams
router.get("/proxy", async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "url required" });

  const ac = new AbortController();
  res.on("close", () => ac.abort());

  try {
    const headers = upstreamHeaders(url, parseHeaders(req.query.headers, req.query));
    // Bun's fetch buffers bodies without backpressure, so an open-ended range on a
    // multi-GB mp4 would pull the whole file into RAM — serve it in bounded chunks
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), start + MAX_CHUNK - 1) : start + MAX_CHUNK - 1;
      headers.Range = `bytes=${start}-${end}`;
    } else if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const r = await fetch(url, { headers, signal: ac.signal });
    if (!r.ok) return res.status(r.status).end();

    const ct = r.headers.get("content-type") || "";
    res.setHeader("Access-Control-Allow-Origin", "*");

    // many hosts serve playlists without .m3u8 or an mpegurl type, so sniff the first bytes
    const reader = r.body?.getReader();
    const first = reader ? await reader.read() : { done: true };
    const head = first.value ? new TextDecoder().decode(first.value.subarray(0, 16)) : "";
    const isPlaylist = ct.includes("mpegurl") || head.trimStart().startsWith("#EXTM3U");

    if (isPlaylist) {
      const chunks = first.value ? [first.value] : [];
      for (let c = await reader.read(); !c.done; c = await reader.read()) chunks.push(c.value);
      const text = rewriteHlsPlaylist(
        new TextDecoder().decode(Buffer.concat(chunks)),
        r.url || url,
        typeof req.query.headers === "string" ? req.query.headers : "",
      );
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.send(text);
    }

    res.status(r.status);
    for (const h of PASS_HEADERS) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!ct) res.setHeader("Content-Type", "application/octet-stream");
    if (first.done) return res.end();
    res.write(first.value);
    const rest = new ReadableStream({
      async pull(ctrl) {
        const c = await reader.read();
        c.done ? ctrl.close() : ctrl.enqueue(c.value);
      },
      cancel: () => reader.cancel(),
    });
    Readable.fromWeb(rest).on("error", () => res.destroy()).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
    else res.destroy();
  }
});


export default router;
