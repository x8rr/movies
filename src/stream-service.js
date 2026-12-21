import { PROVIDERS, scrapeAll } from "./providers.js";
import { pstreamTasks } from "./pstream.js";

// Short-lived in-memory cache: repeat plays are instant and we hit rate-limited
// provider sites less. Both the web UI and the Stremio addon share this cache.
const CACHE_TTL = 20 * 60 * 1000;
const CACHE_MAX = 200;
const cache = new Map();

export async function scrapeStreams(type, tmdbId, season, episode) {
  const key = [type, tmdbId, season, episode].join(":");
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.streams;

  const store = (streams) => {
    if (!Array.isArray(streams)) return;
    cache.delete(key);
    // Do not cache partial entries still being probed, and clear them if the completed
    // pass found no viable sources. Otherwise an early Checking list could survive after
    // its mirrors were subsequently confirmed dead.
    if (!streams.length || streams.some((stream) => stream.availabilityStatus === "Checking")) return;
    cache.set(key, { at: Date.now(), streams });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  };

  const tasks = [...PROVIDERS, ...pstreamTasks(type)];
  const streams = await scrapeAll(type, tmdbId, season, episode, tasks, store);
  store(streams);
  return streams;
}


/**
 * Merge browser decoder evidence into an already discovered cache entry.
 * Unknown URLs are rejected, so this endpoint cannot create arbitrary top-ranked
 * sources or turn a provider's text label into confirmed quality.
 */
export function recordDecodedStream({ url, width, height } = {}) {
  const decodedWidth = Number(width);
  const decodedHeight = Number(height);
  if (
    typeof url !== "string" || !/^https?:\/\//i.test(url) ||
    !Number.isInteger(decodedWidth) || !Number.isInteger(decodedHeight) ||
    decodedWidth < 16 || decodedHeight < 16 || decodedWidth > 16384 || decodedHeight > 16384
  ) return null;

  for (const entry of cache.values()) {
    const stream = entry.streams.find((candidate) => candidate.url === url);
    if (!stream) continue;
    Object.assign(stream, {
      decodedWidth,
      decodedHeight,
      decodedPixels: decodedWidth * decodedHeight,
      decodedAt: new Date().toISOString(),
      qualityEvidence: "decoded",
      availabilityStatus: "Verified",
      verifiedQuality: `${decodedHeight}p`,
    });
    entry.at = Date.now();
    return stream;
  }
  return null;
}
