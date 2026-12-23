import { PROVIDERS, scrapeAll } from "./providers.js";
import { pstreamTasks } from "./pstream.js";

// Short-lived in-memory cache: repeat plays are instant and we hit rate-limited
// provider sites less. Both the web UI and the Stremio addon share this cache.
// Provider links are often short-lived signed URLs. Keep discovery reusable, but
// re-scrape frequently enough to avoid returning expired links after playback fails.
const CACHE_TTL = 2 * 60 * 1000;
const CACHE_MAX = 200;
const cache = new Map();
const inFlight = new Map();

export async function scrapeStreams(type, tmdbId, season, episode, { refresh = false } = {}) {
  const key = [type, tmdbId, season, episode].join(":");
  if (refresh) cache.delete(key);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.streams;
  if (inFlight.has(key)) return inFlight.get(key);

  const store = (streams) => {
    if (!streams.length) return streams;
    cache.set(key, { at: Date.now(), streams });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return streams;
  };

  const tasks = [...PROVIDERS, ...pstreamTasks(type)];
  cache.delete(key);
  const discovery = scrapeAll(type, tmdbId, season, episode, tasks).then(store)
    .finally(() => inFlight.delete(key));
  inFlight.set(key, discovery);
  return discovery;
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
    if (Date.now() - entry.at >= CACHE_TTL) continue;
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
    return stream;
  }
  return null;
}
