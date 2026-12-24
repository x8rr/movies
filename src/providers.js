import { cinesrcExtract } from "./cinesrc.js";
import { vixsrcExtract } from "./vixsrc.js";
import { vidzeeExtract } from "./vidzee.js";
import { vidrockExtract } from "./vidrock.js";
import { twoembedExtract } from "./twoembed.js";
import { vidfastExtract } from "./vidfast.js";
import { vidupExtract } from "./vidup.js";
import { vidnestExtract } from "./vidnest.js";
import { vidlinkExtract } from "./vidlink.js";
import { vidprimeExtract } from "./vidprime.js";
import { hexaExtract } from "./hexa.js";
import { xpassExtract } from "./xpass.js";
import { autoembedExtract } from "./autoembed.js";
import { videasyExtract } from "./videasy.js";
import { vidzenExtract } from "./vidzen.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const wasmCache = new Map();

async function getWasmModule(vs) {
  if (vs.wasm_url) {
    const key = `u:${vs.w ?? vs.wasm_url}`;
    if (!wasmCache.has(key)) {
      wasmCache.set(
        key,
        fetch(vs.wasm_url, { credentials: "omit" })
          .then((r) => r.arrayBuffer())
          .then((b) => WebAssembly.compile(b)),
      );
    }
    return wasmCache.get(key);
  }
  if (vs.wasm) {
    const key = `b:${vs.w ?? Math.random()}`;
    if (!wasmCache.has(key)) {
      const bin = Buffer.from(vs.wasm, "base64");
      wasmCache.set(key, WebAssembly.compile(bin));
    }
    return wasmCache.get(key);
  }
  return null;
}

async function decryptStreamUrls(encB64, vs) {
  const mod = await getWasmModule(vs);
  if (!mod) return null;
  const inst = await WebAssembly.instantiate(mod, {});
  const { alloc, decrypt, memory } = inst.exports;
  const enc = Buffer.from(encB64, "base64");
  const ptr = alloc(enc.length);
  new Uint8Array(memory.buffer, ptr, enc.length).set(enc);
  const outLen = decrypt(ptr, enc.length);
  const text = new TextDecoder().decode(
    new Uint8Array(memory.buffer, ptr + 12, outLen),
  );
  return text.split("\n").filter(Boolean);
}

async function vidsrcFetch(url, referer) {
  return fetch(url, {
    headers: { "User-Agent": UA, Referer: referer },
  });
}

async function vidsrcExtract(type, tmdbId, season, episode) {
  try {
    const isTV = type !== "movie";
    const srcPath = isTV
      ? `${tmdbId}/${season}/${episode}`
      : String(tmdbId);

    const apiResp = await vidsrcFetch(
      `https://vidsrc.sh/vs_src.php?type=${isTV ? "tv" : "movie"}&id=${srcPath}`,
      "https://vidsrc.sh/",
    );
    const srcText = await apiResp.text();
    let src;
    try {
      ({ src } = JSON.parse(srcText));
    } catch {
      throw new Error(`vs_src ${apiResp.status} returned non-JSON`);
    }
    if (!src) return [];

    const landResp = await vidsrcFetch(src, "https://vidsrc.sh/");
    const landHtml = await landResp.text();
    const cfgMatch = landHtml.match(/window\.CFG\s*=\s*(\{[^}]+\})/);
    if (!cfgMatch) return [];
    const cfg = JSON.parse(cfgMatch[1]);
    const origin = new URL(src).origin;

    const playerResp = await vidsrcFetch(origin + cfg.playerUrl, origin + "/");
    const playerHtml = await playerResp.text();
    const configMatch = playerHtml.match(/window\.CONFIG\s*=\s*(\{.*?\});/s);
    if (!configMatch) return [];
    const config = JSON.parse(configMatch[1]);
    if (config.rateLimited) throw new Error("rate limited");
    if (!config.apiToken) return [];

    let streamApiUrl;
    if (isTV) {
      streamApiUrl = `https://data.vidsrc.sh/api.php?type=tv&tmdb=${tmdbId}&season=${season}&episode=${episode}&stream_urls&api_token=${encodeURIComponent(config.apiToken)}`;
    } else {
      streamApiUrl = `https://data.vidsrc.sh/api.php?type=movie&tmdb=${tmdbId}&stream_urls&api_token=${encodeURIComponent(config.apiToken)}`;
    }

    const streamResp = await vidsrcFetch(streamApiUrl, origin + "/");
    const json = await streamResp.json();
    if (String(json.status_code) !== "200" || !json.data) return [];

    let urls;
    if (typeof json.data.stream_urls === "string" && json.vs) {
      urls = await decryptStreamUrls(json.data.stream_urls, json.vs);
      if (!urls) return [];
    } else if (Array.isArray(json.data.stream_urls)) {
      urls = json.data.stream_urls;
    } else {
      return [];
    }

    // each stream host mints an IP-bound segment token; it only does so for the
    // requester that was granted stream_urls, proven by forwarding the api_token
    const hostTokens = new Map();
    for (const u of urls) {
      const host = new URL(u).origin;
      if (!hostTokens.has(host)) {
        hostTokens.set(
          host,
          fetch(`${host}/generate.php?api_token=${encodeURIComponent(config.apiToken)}`, {
            headers: { "User-Agent": UA, Accept: "application/json", Origin: origin, Referer: origin + "/" },
          })
            .then((r) => (r.ok ? r.text() : ""))
            .then((t) => {
              try {
                const j = JSON.parse(t);
                return typeof j === "string"
                  ? j
                  : j.token || j.data || j.string || j.result || "";
              } catch {
                return t.trim();
              }
            })
            .catch(() => ""),
        );
      }
    }

    const results = [];
    for (const rawUrl of urls) {
      const host = new URL(rawUrl).origin;
      const token = await hostTokens.get(host);
      let url = rawUrl;
      if (token && url.includes("__TOKEN__")) url = url.split("__TOKEN__").join(token);
      else if (token) url += (url.includes("?") ? "&" : "?") + "token=" + token;
      results.push({
        url,
        // static playlists live at suffix-less /pl/<id> paths
        type: /\.(mp4|mkv)(\?|$)/i.test(rawUrl) ? "file" : "hls",
        provider: "vidsrc",
        providerName: "VidSrc",
        headers: { Referer: origin + "/", Origin: origin },
      });
    }
    return results;
  } catch (e) {
    console.log("[vidsrc] error:", e.message);
    return [];
  }
}

// a single slow provider must not hold up the response
const PROVIDER_TIMEOUT = 15000;
// once something is found, wait this much longer for the rest
const GRACE_AFTER_FIRST = 6000;
const HARD_DEADLINE = 18000;
const CHECK_TIMEOUT = 6000;
// smaller than any real media segment; dead hosts often swap segments for 1x1 PNGs
const MIN_SEGMENT_BYTES = 1024;
// how far into a segment to look for video hidden behind a decoy image
const MAX_DECOY_BYTES = 1024 * 1024;
const TS_PACKET = 188;

function firstNonEmpty(...extractors) {
  return async (...args) => {
    for (const extract of extractors) {
      const streams = await extract(...args);
      if (streams.length) return streams;
    }
    return [];
  };
}

const PROVIDERS = [
  // autoembed.me is a second front door to vidsrc.sh's backend (same files, same hosts),
  // so it's only asked when vidsrc itself comes back empty
  { id: "vidsrc", name: "VidSrc", extract: firstNonEmpty(vidsrcExtract, autoembedExtract) },
  { id: "videasy", name: "Videasy", extract: videasyExtract },
  { id: "vidzen", name: "VidZen", extract: vidzenExtract },
  { id: "cinesrc", name: "CineSrc", extract: cinesrcExtract },
  { id: "vixsrc", name: "VixSrc", extract: vixsrcExtract },
  { id: "vidzee", name: "VidZee", extract: vidzeeExtract },
  { id: "vidrock", name: "VidRock", extract: vidrockExtract },
  { id: "twoembed", name: "2Embed", extract: twoembedExtract },
  { id: "vidnest", name: "VidNest", extract: vidnestExtract },
  { id: "hexa", name: "Hexa", extract: hexaExtract },
  { id: "vidprime", name: "VidPrime", extract: vidprimeExtract },
  { id: "xpass", name: "XPass", extract: xpassExtract },
  // vidfast/vidup are one backend behind two domains, each needing a
  // ~150MB sandbox — try them one at a time so a rate limit on one isn't fatal
  {
    id: "vidfast",
    name: "VidFast",
    extract: firstNonEmpty(vidfastExtract, vidupExtract),
    timeout: HARD_DEADLINE,
  },
  // MovieBox mp4s, mostly HEVC (labelled), so they sit late in the fallback order
  { id: "vidlink", name: "VidLink", extract: vidlinkExtract },
];


function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((r) => (timer = setTimeout(() => r([]), ms))),
  ]).finally(() => clearTimeout(timer));
}

// Absolute URL for a playlist entry. Some hosts put a `token` only on the master URL and
// expect it on every child request, so it's carried over (the proxy does the same).
export function childUrl(ref, base, token) {
  let abs = new URL(ref, base).href;
  if (token && !abs.includes("token=")) abs += (abs.includes("?") ? "&" : "?") + "token=" + token;
  return abs;
}

// Some hosts prefix every MPEG-TS segment with a throwaway picture so their uploads pass as
// images. hls.js only looks for TS near the start of a segment, so the prefix has to go.
export function isImage(b) {
  const magic = b.length >= 12 ? Buffer.from(b.buffer, b.byteOffset, 12).toString("latin1") : "";
  return /^(\xff\xd8\xff|\x89PNG|GIF8|BM|RIFF[\s\S]{4}WEBP)/.test(magic);
}

// Offset of the first run of TS packets at or after `from`, or -1.
function tsOffset(buf, from) {
  const span = 3 * TS_PACKET;
  for (let i = buf.indexOf(0x47, from); i >= 0 && i + span < buf.length; i = buf.indexOf(0x47, i + 1)) {
    if (buf[i + TS_PACKET] === 0x47 && buf[i + 2 * TS_PACKET] === 0x47 && buf[i + span] === 0x47) return i;
  }
  return -1;
}

// Reads on from a segment that starts with an image (`head` is what `reader` gave so far)
// until the TS data hidden behind it. `at` is its offset in `buf`, or -1 for a plain image.
export async function findTs(reader, head) {
  let buf = Buffer.from(head);
  let from = 0;
  for (;;) {
    const at = tsOffset(buf, from);
    if (at >= 0 || buf.length >= MAX_DECOY_BYTES) return { at, buf };
    from = Math.max(0, buf.length - 3 * TS_PACKET);
    const c = await reader.read();
    if (c.done) return { at, buf };
    buf = Buffer.concat([buf, c.value]);
  }
}

async function looksLikeMedia(r) {
  if (!r.ok || !r.body) return false;
  const reader = r.body.getReader();
  const chunks = [];
  let n = 0;
  while (n < MIN_SEGMENT_BYTES) {
    const c = await reader.read();
    if (c.done) break;
    chunks.push(c.value);
    n += c.value.length;
  }
  let ok = n >= MIN_SEGMENT_BYTES;
  if (ok) {
    const buf = Buffer.concat(chunks);
    if (isImage(buf)) ok = (await findTs(reader, buf)).at >= 0;
    else {
      const head = new TextDecoder().decode(buf.subarray(0, 32)).trimStart();
      ok = !head.startsWith("<") && !head.startsWith("{");
    }
  }
  reader.cancel().catch(() => {});
  return ok;
}

// Headers for a request to a stream host: browser-ish defaults, overridden by the stream's
// own `headers` (case-insensitively). A null value drops the header altogether.
export function upstreamHeaders(url, extra = {}) {
  const out = { "User-Agent": UA, Referer: new URL(url).origin + "/" };
  for (const [k, v] of Object.entries(extra)) {
    for (const have of Object.keys(out)) if (have.toLowerCase() === k.toLowerCase()) delete out[have];
    if (v !== null) out[k] = v;
  }
  return out;
}

// Stream CDNs answer the odd request with 403 or 429 and serve it on the next try, while
// hls.js gives up on the first 4xx.
export async function fetchUpstream(url, init) {
  const r = await fetch(url, init);
  if (r.status !== 403 && r.status !== 429) return r;
  r.body?.cancel();
  await Bun.sleep(Math.min(Number(r.headers.get("retry-after")) || 0.5, 2) * 1000);
  return fetch(url, init);
}

// Requests are made like the proxy makes them, so "alive" means playable through it.
// HLS is followed master -> media playlist -> segments from half and three quarters in:
// hosts that pulled a title often keep serving its playlists (and the first segments)
// while the rest are gone or replaced.
async function isAlive(stream) {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT);
  const get = (url, extra) =>
    fetchUpstream(url, { headers: { ...upstreamHeaders(url, stream.headers), ...extra }, signal });
  try {
    if (stream.type !== "hls") {
      const r = await get(stream.url, { Range: "bytes=0-0" });
      r.body?.cancel();
      return r.ok && !(r.headers.get("content-type") || "").includes("text/html");
    }
    let url = stream.url;
    for (let depth = 0; depth < 3; depth++) {
      const r = await get(url);
      const text = r.ok ? await r.text() : "";
      if (!text.trimStart().startsWith("#EXTM3U")) return false;
      const refs = text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      if (!refs.length) return false;
      const child = (ref) => childUrl(ref, r.url || url, new URL(url).searchParams.get("token"));
      if (!text.includes("#EXT-X-STREAM-INF")) {
        const samples = new Set([refs[refs.length >> 1], refs[(refs.length * 3) >> 2]]);
        const ok = await Promise.all([...samples].map(async (ref) => looksLikeMedia(await get(child(ref)))));
        return ok.every(Boolean);
      }
      url = child(refs[0]);
    }
    return false;
  } catch {
    return false;
  }
}

// tasks: [{ id, extract }] — runs all in parallel, returns live streams in task order.
// Streams count as soon as their own liveness check passes, so one slow host doesn't
// hold back the rest of its provider. Returns early once the grace window after the
// first live stream passes; onSettled gets the full set when the stragglers finish.
export async function scrapeAll(type, tmdbId, season, episode, tasks = PROVIDERS, onSettled) {
  // slots[task][stream]: the stream once verified, false once it failed, undefined while checking
  const slots = tasks.map(() => []);
  let onLive = () => {};
  const pending = tasks.map((p, i) =>
    withTimeout(
      Promise.resolve()
        .then(() => p.extract(type, tmdbId, season, episode))
        .then((streams) =>
          Promise.all(
            streams.map(async (s, j) => {
              slots[i][j] = (await isAlive(s)) && s;
              if (slots[i][j]) onLive();
            }),
          ),
        )
        .catch(() => {}),
      p.timeout ?? PROVIDER_TIMEOUT,
    ),
  );

  const collect = () => slots.flatMap((s) => s.filter(Boolean));
  if (onSettled) Promise.all(pending).then(() => onSettled(collect()));

  await new Promise((resolve) => {
    let grace = null;
    const hard = setTimeout(resolve, HARD_DEADLINE);
    const done = () => {
      clearTimeout(hard);
      clearTimeout(grace);
      resolve();
    };
    Promise.all(pending).then(done);
    onLive = () => (grace ??= setTimeout(done, GRACE_AFTER_FIRST));
  });

  return collect();
}

export { PROVIDERS };
