// Videasy's backend (api.wecollege.net), the one behind the vidy.st player.
import { tmdb } from "./tmdb.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SITE = "https://www.vidy.st";
const API = "https://api.wecollege.net";
// the API answers 403 to anything that doesn't look like the player's own cross-site fetch
const API_HEADERS = {
  "User-Agent": UA,
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: SITE,
  Referer: SITE + "/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "cross-site",
};
const TIMEOUT = 8000;
// Original-audio servers with HLS output, best first; each has its own upstream, so any one
// may lack a title. Left out: boise and portland (same files as miami and chicago), nashville
// (DASH), vegas (hangs) and the dub-only ones.
const SERVERS = ["phoenix", "miami", "seattle", "reno", "austin", "chicago"];

// ---- response cipher, ported from the player bundle: base64url, XORed with a seeded keystream ----

function fmix(x) {
  x ^= x >>> 16;
  x = Math.imul(x, 2246822507);
  x ^= x >>> 13;
  x = Math.imul(x, 3266489909);
  return (x ^ (x >>> 16)) >>> 0;
}

function rotl(x, n) {
  n &= 31;
  return n ? ((x << n) | (x >>> (32 - n))) >>> 0 : x >>> 0;
}

function decrypt(payload, seed, mediaId) {
  const data = Buffer.from(payload, "base64url");
  let hash = 2166136261; // FNV-1a
  for (let i = 0; i < seed.length; i++) hash = Math.imul(hash ^ seed.charCodeAt(i), 16777619) >>> 0;
  let s = fmix(fmix(hash) ^ fmix((Number(mediaId) ^ 2654435769) >>> 0));
  // sparse on purpose: the keystream branches on whether a slot has been written
  const state = new Array(61);
  for (let i = 0; i < 8; i++) {
    const slot = s % 61;
    s = rotl((s + 2654435769) >>> 0, 7 + i);
    state[slot] = (s ^ fmix(s)) >>> 0;
    s = fmix((s + slot) >>> 0);
  }
  let acc = fmix((2779096485 ^ s) >>> 0);
  for (let i = 0; i < data.length; i++) {
    if (!(i & 3)) {
      const slot = acc % 61;
      const k = (state[slot] ^ Math.imul(2654435769, (i >>> 2) + 1)) >>> 0;
      const mix = (slot in state ? acc | k : acc ^ k) >>> 0;
      const l = (rotl((mix + acc) >>> 0, slot) ^ rotl(acc, Math.imul(slot, 7))) >>> 0;
      acc = state[slot] = fmix((l + 2654435769) >>> 0);
    }
    data[i] ^= acc >>> ((i & 3) * 8);
  }
  if (data.toString("latin1", 0, 4) !== "mvm1") throw new Error("decrypt failed (cipher changed?)");
  return JSON.parse(data.toString("utf8", 4));
}

async function apiGet(path) {
  const r = await fetch(API + path, { headers: API_HEADERS, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) {
    r.body?.cancel();
    const e = new Error(`${path.split("?")[0]} ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.text();
}

function height(source) {
  return parseInt(source.quality, 10) || 0;
}

// One stream per server: its adaptive master when it offers one, else the best rendition.
// Labels are either resolutions ("1080p"), "Auto"/"Auto HLS", or audio languages ("English").
function pick(data) {
  const usable = (data.sources || []).filter((s) => s?.url && !/^(hindi|german|french|spanish)/i.test(s.quality));
  if (!usable.length) return null;
  const best = usable.reduce((a, b) => (height(b) > height(a) ? b : a));
  return { url: data.playlist || best.url, quality: height(best) ? height(best) + "p" : undefined };
}

export async function videasyExtract(type, tmdbId, season, episode) {
  try {
    const isTV = type !== "movie";
    const [info, seedText] = await Promise.all([
      tmdb(`/${isTV ? "tv" : "movie"}/${tmdbId}`, { append_to_response: "external_ids" }),
      apiGet(`/seed?mediaId=${tmdbId}`),
    ]);
    const { seed } = JSON.parse(seedText);
    const query = new URLSearchParams({
      // the player encodes the title once itself and once more as a query param
      title: encodeURIComponent(info.title || info.name),
      mediaType: isTV ? "tv" : "movie",
      year: (info.release_date || info.first_air_date || "").slice(0, 4),
      totalSeasons: info.number_of_seasons ?? 1,
      seasonId: isTV ? season : 1,
      episodeId: isTV ? episode : 1,
      tmdbId,
      imdbId: info.external_ids?.imdb_id || "",
      seed,
    });

    const results = await Promise.all(
      SERVERS.map(async (server) => {
        try {
          const data = decrypt(await apiGet(`/${server}/sources?${query}`), seed, tmdbId);
          const found = pick(data);
          if (!found) return null;
          const stream = {
            url: found.url,
            type: /\.(mp4|mkv)(\?|$)/i.test(found.url) ? "file" : "hls",
            provider: "videasy",
            providerName: `Videasy ${server[0].toUpperCase()}${server.slice(1)}`,
            headers: { Referer: SITE + "/", Origin: SITE },
          };
          if (found.quality) stream.quality = found.quality;
          return stream;
        } catch (e) {
          // 404/500 is how a server says it doesn't have the title
          if (e.status !== 404 && e.status !== 500) console.log("[videasy] error:", server, e.message);
          return null;
        }
      }),
    );
    return results.filter(Boolean);
  } catch (e) {
    console.log("[videasy] error:", e.message);
    return [];
  }
}
