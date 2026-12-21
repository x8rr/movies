import { cinesrcExtract } from "./cinesrc.js";
import { vidsparkExtract } from "./vidspark.js";
import { vixsrcExtract } from "./vixsrc.js";
import { vidzeeExtract } from "./vidzee.js";
import { vidrockExtract } from "./vidrock.js";
import { twoembedExtract } from "./twoembed.js";
import { vidfastExtract } from "./vidfast.js";
import { vidcoreExtract } from "./vidcore.js";
import { vidupExtract } from "./vidup.js";
import { vidnestExtract } from "./vidnest.js";
import { vidlinkExtract } from "./vidlink.js";
import { vidprimeExtract } from "./vidprime.js";
import { hexaExtract } from "./hexa.js";
import { xpassExtract } from "./xpass.js";
import { autoembedExtract } from "./autoembed.js";
import { hlsPlaylistInfo, preferredProviderRank, qualityHeight } from "./quality.js";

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

// Keep provider requests concurrent, but allow the larger VidFast extractor enough time
// to return its server list. The user-facing response still has a firm 10-second ceiling.
const PROVIDER_TIMEOUT = 20000;
// Let slower, higher-quality mirrors finish after the first candidate without blocking forever.
const GRACE_AFTER_FIRST = 18000;
const HARD_DEADLINE = 20000;
const CHECK_TIMEOUT = 5000;
const PREFERRED_HEAD_START_MS = 500;
const MAX_HLS_VARIANT_PROBES = 6;
const streamProbeCache = new WeakMap();
// smaller than any real media segment; dead hosts often swap segments for 1x1 PNGs
const MIN_SEGMENT_BYTES = 1024;

function firstNonEmpty(...extractors) {
  return async (...args) => {
    for (const extract of extractors) {
      const streams = await extract(...args);
      if (streams.length) return streams;
    }
    return [];
  };
}

export function firstPlayable(...extractors) {
  return async (...allArgs) => {
    const publishCandidates = typeof allArgs.at(-1) === "function" ? allArgs.pop() : null;
    const uncertain = [];
    for (const extract of extractors) {
      let streams = [];
      try {
        streams = await extract(...allArgs);
      } catch {
        continue;
      }
      if (!Array.isArray(streams) || !streams.length) continue;

      // Surface the mirror list immediately so the 10-second response can include
      // VidFast even while its deeper segment probe is still running.
      publishCandidates?.(streams);
      const checked = await Promise.all(
        streams.map(async (stream) => ({ stream, status: await probeStream(stream) })),
      );
      const viable = checked.filter(({ status }) => status !== "Broken").map(({ stream, status }) => {
        stream.availabilityStatus = status;
        return stream;
      });
      const verified = viable.filter((stream) => stream.availabilityStatus === "Verified");
      uncertain.push(...viable.filter((stream) => stream.availabilityStatus !== "Verified"));

      // Replace the early Checking list after validation so a dead sibling cannot leak
      // into a partial response while the next VidFast-family fallback is being tried.
      const available = new Map();
      for (const stream of [...uncertain, ...verified]) available.set(stream.url, stream);
      const current = [...available.values()];
      publishCandidates?.(current, true);
      if (verified.length) return current;
    }

    const unique = new Map();
    for (const stream of uncertain) if (!unique.has(stream.url)) unique.set(stream.url, stream);
    const result = [...unique.values()];
    publishCandidates?.(result, true);
    return result;
  };
}

const PROVIDERS = [
  // Keep the requested high-quality VidFast family first in stable ties. All providers
  // still run concurrently, and the final list is ranked by measured stream metadata.
  // These domains share one backend, so try them sequentially to avoid rate-limit bursts.
  {
    id: "vidfast",
    name: "VidFast",
    extract: firstPlayable(vidfastExtract, vidcoreExtract, vidupExtract),
    timeout: HARD_DEADLINE,
  },
  { id: "vidlink", name: "VidLink", extract: vidlinkExtract },
  // autoembed.me is a second front door to vidsrc.sh's backend (same files, same hosts),
  // so it's only asked when vidsrc itself comes back empty.
  { id: "vidsrc", name: "VidSrc", extract: firstNonEmpty(vidsrcExtract, autoembedExtract) },
  { id: "cinesrc", name: "CineSrc", extract: cinesrcExtract },
  { id: "vidspark", name: "VidSpark", extract: vidsparkExtract },
  { id: "vixsrc", name: "VixSrc", extract: vixsrcExtract },
  { id: "vidzee", name: "VidZee", extract: vidzeeExtract },
  { id: "vidrock", name: "VidRock", extract: vidrockExtract },
  { id: "twoembed", name: "2Embed", extract: twoembedExtract },
  { id: "vidnest", name: "VidNest", extract: vidnestExtract },
  { id: "hexa", name: "Hexa", extract: hexaExtract },
  { id: "vidprime", name: "VidPrime", extract: vidprimeExtract },
  { id: "xpass", name: "XPass", extract: xpassExtract },
];


function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((r) => (timer = setTimeout(() => r([]), ms))),
  ]).finally(() => clearTimeout(timer));
}

// Resolve a playlist entry and carry forward signed query parameters when the child
// remains on the same host. Some CDNs require more than a literal `token` parameter.
const AUTH_QUERY_KEY = /^(?:token|auth|access[_-]?token|sig(?:nature)?|expires?|expiry|policy|key-pair-id|hdnts|jwt|hash|verify|x-amz-.+|x-goog-.+|x-oss-.+)$/i;

export function childUrl(ref, base, token) {
  const parent = new URL(base);
  const child = new URL(ref, parent);
  if (child.origin === parent.origin) {
    for (const [key, value] of parent.searchParams) {
      if (AUTH_QUERY_KEY.test(key) && !child.searchParams.has(key)) child.searchParams.append(key, value);
    }
  }
  if (token && !child.searchParams.has("token")) child.searchParams.set("token", token);
  return child.href;
}

async function looksLikeMedia(response) {
  if (!response.ok || !response.body) return false;
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (bytes < MIN_SEGMENT_BYTES) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunks.push(chunk.value);
    bytes += chunk.value.length;
  }
  reader.cancel().catch(() => {});
  if (bytes < MIN_SEGMENT_BYTES) return false;
  const head = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, 64)).trimStart();
  return !head.startsWith("<") && !head.startsWith("{") && !head.startsWith("#EXTM3U");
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

function recordHlsInfo(stream, info) {
  if (info.variants.length) {
    stream.hlsVariants = info.variants;
    stream.hlsMetadata = info.metadata;
    if (info.quality) stream.quality = info.quality;
    if (info.bandwidth) stream.bandwidth = info.bandwidth;
    if (info.averageBandwidth) stream.averageBandwidth = info.averageBandwidth;
    if (info.codecs) stream.codec = info.codecs;
    if (info.videoRange) stream.videoRange = info.videoRange;
    if (info.frameRate) stream.frameRate = info.frameRate;
  } else if (info.durationSeconds && info.hasEndList) {
    stream.hlsDurationSeconds = info.durationSeconds;
  }
}

function firstPlaylistUri(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#"));
}

function hardHttpFailure(response) {
  return response.status === 404 || response.status === 410;
}

async function probeHlsUrl(stream, url, depth, state) {
  if (depth > 3) return { status: "Unverified" };
  let response;
  try {
    response = await state.get(url);
  } catch {
    state.transientFailure = true;
    return { status: "Unverified" };
  }
  if (!response.ok) {
    if (hardHttpFailure(response)) state.hardFailures++;
    else state.transientFailure = true;
    return { status: "Unverified" };
  }

  const text = await response.text();
  if (!text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
    state.hardFailures++;
    return { status: "Unverified" };
  }

  const finalUrl = response.url || url;
  const info = hlsPlaylistInfo(text);
  recordHlsInfo(stream, info);

  if (info.isMaster) {
    const variants = info.variants
      .filter((variant) => variant.uri)
      .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)
      .slice(0, MAX_HLS_VARIANT_PROBES);
    const workingVariants = [];

    // A master may list an obsolete 360p URL before a perfectly healthy 4K variant.
    // Probe the best variants first and continue after a bad one instead of rejecting
    // the entire provider on its first child playlist.
    for (const variant of variants) {
      const child = childUrl(variant.uri, finalUrl, new URL(finalUrl).searchParams.get("token"));
      const result = await probeHlsUrl(stream, child, depth + 1, state);
      if (result.status === "Verified") {
        workingVariants.push(variant);
        stream.verifiedQuality = variant.quality || result.quality || stream.verifiedQuality;
        stream.verifiedBandwidth = variant.bandwidth || result.bandwidth || stream.verifiedBandwidth;
        if (!stream.hlsVerifiedVariantUrl || variant.height > qualityHeight(stream.verifiedQuality)) {
          stream.hlsVerifiedVariantUrl = result.mediaPlaylistUrl || child;
          stream.hlsVerifiedVariantHasAudioGroup = Boolean(variant.audioGroup);
        }
      }
    }

    workingVariants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    stream.workingHlsVariants = workingVariants;
    const best = workingVariants[0];
    if (best) {
      stream.verifiedQuality = best.quality || (best.height ? String(best.height) + "p" : stream.verifiedQuality);
      stream.verifiedBandwidth = best.bandwidth || best.averageBandwidth || stream.verifiedBandwidth;
      stream.hlsVerifiedVariantUrl = childUrl(best.uri, finalUrl, new URL(finalUrl).searchParams.get("token"));
      stream.hlsVerifiedVariantHasAudioGroup = Boolean(best.audioGroup);
    }
    if (workingVariants.length) return { status: "Verified", quality: stream.verifiedQuality };
    return { status: state.transientFailure ? "Unverified" : "Unverified" };
  }

  const uri = firstPlaylistUri(text);
  if (!uri) {
    // A live playlist can be between segment refreshes. It is still worth returning
    // when the playlist itself is valid; the player can retry on its next refresh.
    return { status: info.hasEndList ? "Unverified" : "Unverified", mediaPlaylistUrl: finalUrl };
  }

  const segmentUrl = childUrl(uri, finalUrl, new URL(finalUrl).searchParams.get("token"));
  let segment;
  try {
    segment = await state.get(segmentUrl);
  } catch {
    state.transientFailure = true;
    return { status: "Unverified", mediaPlaylistUrl: finalUrl };
  }
  if (await looksLikeMedia(segment)) {
    if (info.durationSeconds && info.hasEndList) stream.hlsDurationSeconds = info.durationSeconds;
    return {
      status: "Verified",
      quality: stream.verifiedQuality || info.quality,
      bandwidth: stream.verifiedBandwidth || info.bandwidth,
      mediaPlaylistUrl: finalUrl,
    };
  }
  if (hardHttpFailure(segment)) state.hardFailures++;
  else state.transientFailure = true;
  return { status: "Unverified", mediaPlaylistUrl: finalUrl };
}

/** A bounded liveness check that keeps uncertain sources but removes clearly dead ones. */
export async function probeStream(stream) {
  if (stream && typeof stream === "object" && streamProbeCache.has(stream)) return streamProbeCache.get(stream);
  const priorStatus = String(stream?.availabilityStatus || "");
  if (["Verified", "Unverified", "Broken"].includes(priorStatus)) {
    if (stream && typeof stream === "object") streamProbeCache.set(stream, priorStatus);
    return priorStatus;
  }
  const signal = AbortSignal.timeout(CHECK_TIMEOUT);
  const get = (url, extra = {}) =>
    fetch(url, { headers: { ...upstreamHeaders(url, stream.headers), ...extra }, signal });
  let status = "Unverified";
  try {
    if (stream.type === "hls") {
      const state = { get, hardFailures: 0, transientFailure: false };
      const result = await probeHlsUrl(stream, stream.url, 0, state);
      status = result.status;
      // If every attempted HLS variant is definitely gone (and none timed out), it's
      // a dead source. Transient/authorization responses remain visible as unverified.
      if (state.hardFailures >= Math.min(MAX_HLS_VARIANT_PROBES, stream.hlsVariants?.length || 1) && !state.transientFailure) {
        status = "Broken";
      }
    } else {
      const response = await get(stream.url, { Range: "bytes=0-1023" });
      const contentType = response.headers.get("content-type") || "";
      const reader = response.body?.getReader();
      const first = reader ? await reader.read() : { done: true };
      const head = first.value ? new TextDecoder().decode(first.value.subarray(0, 64)).trimStart() : "";
      reader?.cancel().catch(() => {});

      if (/mpegurl/i.test(contentType) || head.startsWith("#EXTM3U")) {
        stream.type = "hls";
        const state = { get, hardFailures: 0, transientFailure: false };
        const result = await probeHlsUrl(stream, stream.url, 0, state);
        status = result.status;
      } else if (response.ok && !/text\/html|application\/json/i.test(contentType) && !head.startsWith("<") && !head.startsWith("{")) {
        status = "Verified";
        if (contentType) stream.mimeType = contentType.split(";")[0];
        const total = response.headers.get("content-range")?.split("/").pop();
        const length = Number(response.status === 206 && total !== "*" ? total : response.headers.get("content-length") || total);
        if (!stream.contentLength && Number.isSafeInteger(length) && length > 0) stream.contentLength = length;
        if (stream.type !== "file" && /^video\//i.test(contentType)) stream.type = "file";
      } else if (hardHttpFailure(response) || /text\/html|application\/json/i.test(contentType) || head.startsWith("<")) {
        status = "Broken";
      }
    }
  } catch {
    status = "Unverified";
  }

  stream.availabilityStatus = status;
  if (stream && typeof stream === "object") streamProbeCache.set(stream, status);
  return status;
}

// tasks: [{ id, extract }] — preferred providers receive a short head start, then
// every fallback runs concurrently. Final ranking is independent of this probe order.
export function orderProviderTasks(tasks) {
  return [...tasks].sort((a, b) => preferredProviderRank(a) - preferredProviderRank(b));
}

export async function scrapeAll(type, tmdbId, season, episode, tasks = PROVIDERS, onSettled) {
  tasks = orderProviderTasks(tasks);
  const hasPreferredTask = tasks.some((task) => preferredProviderRank(task) < 100);
  const slots = tasks.map(() => []);
  let onCandidate = () => {};
  const collect = () => slots.flatMap((slot) => slot.filter(Boolean));

  const publish = (index, streams, replace = false) => {
    const existing = new Map(replace ? [] : slots[index].filter(Boolean).map((stream) => [stream.url, stream]));
    for (const stream of Array.isArray(streams) ? streams : []) {
      if (!stream?.url) continue;
      const previous = existing.get(stream.url);
      if (previous) {
        const oldStatus = previous.availabilityStatus;
        Object.assign(previous, stream);
        if (!stream.availabilityStatus) previous.availabilityStatus = oldStatus || "Checking";
      } else {
        existing.set(stream.url, {
          ...stream,
          availabilityStatus: stream.availabilityStatus || "Checking",
        });
      }
    }
    slots[index] = [...existing.values()];
    if (streams?.length) onCandidate();
  };

  const work = tasks.map((provider, i) =>
    Promise.resolve()
      .then(() => hasPreferredTask && preferredProviderRank(provider) >= 100
        ? new Promise((resolve) => setTimeout(resolve, PREFERRED_HEAD_START_MS))
        : undefined)
      .then(() => provider.extract(type, tmdbId, season, episode, (streams, replace) => publish(i, streams, replace)))
      .then(async (streams) => {
        const candidates = Array.isArray(streams) ? streams.filter((stream) => stream?.url) : [];
        publish(i, candidates, true);

        await Promise.all(
          candidates.map(async (stream) => {
            const candidate = slots[i].find((entry) => entry.url === stream.url);
            if (!candidate) return;
            const status = await probeStream(candidate);
            if (status === "Broken") {
              slots[i] = slots[i].filter((entry) => entry.url !== stream.url);
              return;
            }
            candidate.availabilityStatus = status;
            if (status === "Verified") onCandidate();
          }),
        );
      })
      .catch(() => {
        slots[i] = [];
      }),
  );

  const pending = work.map((promise, i) => withTimeout(promise, tasks[i].timeout ?? PROVIDER_TIMEOUT));
  if (onSettled) {
    Promise.allSettled(work)
      .then(() => onSettled(collect()))
      .catch(() => {});
  }

  await new Promise((resolve) => {
    let grace = null;
    const hard = setTimeout(() => {
      clearTimeout(grace);
      resolve();
    }, HARD_DEADLINE);
    const done = () => {
      clearTimeout(hard);
      clearTimeout(grace);
      resolve();
    };
    Promise.all(pending).then(done);
    onCandidate = () => (grace ??= setTimeout(done, GRACE_AFTER_FIRST));
  });

  return collect();
}

export { PROVIDERS };
