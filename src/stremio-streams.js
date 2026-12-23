import { upstreamHeaders } from "./providers.js";
import {
  availabilityRank,
  confirmedQualityDimensions,
  confirmedQualityHeight,
  confirmedQualityPixels,
  estimateHlsSizeBytes,
  preferredProviderRank,
  qualityEvidenceRank,
  qualityGrade,
  qualityGradeValue,
  streamQualityDisplay,
  streamQualityHeight,
  streamQualityLabel,
  streamSizeBytes,
} from "./quality.js";

const DOLBY_VISION_LABEL =
  /\b(?:dv|dovi|dolby[\s._-]*vision)\b|\b(?:dvhe|dvh1|dva1|dvc1)(?:[.\d]|$)/i;
const HDR10_LABEL = /\bhdr[\s._-]*10(?:\+)?(?!\d)/i;
const DV_PROFILE_8 = /\b(?:dvhe|dvh1)\.08(?:\.|\b|$)/i;
const FILE_URL = /\.(?:mp4|mkv|webm|mov|m4v|avi)(?:$|[?#])/i;
const MAX_HEAD_PROBES = 48;
const HEAD_TIMEOUT_MS = 2000;
const GET_SIZE_TIMEOUT_MS = 2000;
const MAX_RETURNED_STREAMS = 32;
const GIB = 1024 ** 3;

const LABEL_FIELDS = [
  "quality",
  "resolution",
  "videoResolution",
  "providerName",
  "provider",
  "name",
  "title",
  "label",
  "description",
  "codec",
  "codecName",
  "videoCodec",
  "dynamicRange",
  "hdr",
  "hdrType",
  "format",
  "source",
  "hlsMetadata",
  "hlsVariants",
];
const FALLBACK_FIELDS = [
  "hdr10Fallback",
  "hasHdr10Fallback",
  "fallback",
  "fallbacks",
  "fallbackQuality",
  "alternateQuality",
  "alternative",
  "alternatives",
];

function flattenLabel(value) {
  if (typeof value === "string" || typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(flattenLabel);
  if (value && typeof value === "object") {
    return [
      ...LABEL_FIELDS.map((key) => value[key]).filter((part) => part != null).flatMap(flattenLabel),
    ];
  }
  return [];
}

export function streamDescriptor(stream) {
  return [
    ...LABEL_FIELDS.map((key) => stream?.[key]).filter((value) => value != null).flatMap(flattenLabel),
    ...FALLBACK_FIELDS.map((key) => stream?.[key]).filter((value) => value != null).flatMap(flattenLabel),
  ].join(" ");
}

export function hasHdr10Fallback(stream) {
  if (stream?.hdr10Fallback === true || stream?.hasHdr10Fallback === true) return true;
  const descriptor = streamDescriptor(stream);
  return HDR10_LABEL.test(descriptor) || DV_PROFILE_8.test(descriptor);
}

export function isDolbyVisionStream(stream) {
  return DOLBY_VISION_LABEL.test(streamDescriptor(stream));
}

/** Keep more source types; retain the Titan OS Dolby Vision safety rule. */
export function isCompatibleStream(stream) {
  return !(isDolbyVisionStream(stream) && !hasHdr10Fallback(stream));
}

export function isFileStream(stream) {
  if (stream?.type === "file") return true;
  if (/^video\//i.test(String(stream?.mimeType || stream?.contentType || ""))) return true;
  try {
    return FILE_URL.test(new URL(stream?.url).pathname);
  } catch {
    return false;
  }
}

function contentLength(stream) {
  const value = Number(stream?.contentLength || stream?.sizeBytes);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function advertisedBandwidth(stream) {
  const value = Number(stream?.verifiedBandwidth || stream?.averageBandwidth || stream?.bandwidth || stream?.bitrate);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function availabilityBonus(stream) {
  const status = String(stream?.availabilityStatus || stream?.availability || "").toLowerCase();
  if (["verified", "working", "playable"].includes(status)) return 8;
  if (["broken", "failed", "unavailable"].includes(status)) return -30;
  return 0;
}

export function streamRankScore(stream) {
  const height = confirmedQualityHeight(stream);
  const advertisedHeight = streamQualityHeight(stream);
  // Advertised labels contribute no positive resolution or grade score. They can
  // only trigger cautious penalties such as CAM or a suspiciously tiny "4K" file.
  const resolutionScore = height >= 4320 ? 70 : height >= 2160 ? 60 : height >= 1440 ? 50 : height >= 1080 ? 40 : height >= 720 ? 30 : height > 0 ? 18 : 0;
  const gradeScore = height ? (qualityGradeValue(stream.qualityGrade || qualityGrade(stream)) - 1) * 8 : 0;
  const verifiedBits = Number(stream?.verifiedBandwidth) || 0;
  const mbps = height && verifiedBits > 0 ? verifiedBits / 1_000_000 : null;
  const sizeGb = (streamSizeBytes(stream) || 0) / GIB;
  const metricScore = mbps
    ? Math.min(10, Math.log2(mbps + 1) * 2)
    : sizeGb
      ? Math.min(10, Math.log2(sizeGb + 1) * 2)
      : 0;
  const hdrBonus = height >= 2160 && hasHdr10Fallback(stream) ? 3 : 0;
  const poorRelease = /\b(?:360p|480p|cam(?:rip)?|telesync|ts|screener|hdcam(?:rip)?|hdts)\b/i.test(streamDescriptor(stream));
  const tinyUhdFile = advertisedHeight >= 2160 && isFileStream(stream) && sizeGb > 0 && sizeGb < 0.1;
  const qualityPenalty = (poorRelease ? 24 : 0) + (tinyUhdFile ? 45 : 0);
  return resolutionScore + gradeScore + metricScore + hdrBonus + availabilityBonus(stream) - qualityPenalty;
}

export function compareStreamQuality(a, b) {
  // Hard quality gates come before every heuristic and every provider preference.
  const heightDifference = confirmedQualityHeight(b) - confirmedQualityHeight(a);
  if (heightDifference) return heightDifference;
  const pixelDifference = confirmedQualityPixels(b) - confirmedQualityPixels(a);
  if (pixelDifference) return pixelDifference;
  const evidenceDifference = qualityEvidenceRank(b) - qualityEvidenceRank(a);
  if (evidenceDifference) return evidenceDifference;
  const availabilityDifference = availabilityRank(b) - availabilityRank(a);
  if (availabilityDifference) return availabilityDifference;
  const scoreDifference = streamRankScore(b) - streamRankScore(a);
  if (scoreDifference) return scoreDifference;
  const preferenceDifference = preferredProviderRank(a) - preferredProviderRank(b);
  if (preferenceDifference) return preferenceDifference;
  return String(a?.url || "").localeCompare(String(b?.url || ""));
}

async function responseSize(response) {
  const total = response.headers.get("content-range")?.split("/").pop();
  const lengthHeader = response.status === 206 && total !== "*"
    ? total
    : response.headers.get("content-length") || total;
  const length = Number(lengthHeader);
  return Number.isSafeInteger(length) && length > 0 ? length : null;
}

async function headContentLength(stream) {
  try {
    const url = new URL(stream.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;

    const response = await fetch(url, {
      method: "HEAD",
      headers: upstreamHeaders(url.href, stream.headers),
      signal: AbortSignal.timeout(HEAD_TIMEOUT_MS),
    });
    const length = response.ok ? await responseSize(response) : null;
    if (length) return length;
  } catch {
    // Some stream hosts reject HEAD. Try a tiny range request as a fallback.
  }

  try {
    const url = new URL(stream.url);
    const response = await fetch(url, {
      headers: { ...upstreamHeaders(url.href, stream.headers), Range: "bytes=0-0" },
      signal: AbortSignal.timeout(GET_SIZE_TIMEOUT_MS),
    });
    response.body?.cancel();
    return response.ok ? await responseSize(response) : null;
  } catch {
    return null;
  }
}

function describeStream(stream) {
  const bandwidth = advertisedBandwidth(stream);
  const durationSeconds = Number(stream?.hlsDurationSeconds || stream?.durationSeconds) || 0;
  const estimatedSizeBytes =
    Number(stream?.estimatedSizeBytes) ||
    (stream?.type === "hls" ? estimateHlsSizeBytes(bandwidth, durationSeconds) : null);
  const confirmed = confirmedQualityDimensions(stream);
  const advertisedQuality = streamQualityLabel(stream) || stream.quality || null;
  const copy = {
    ...stream,
    advertisedQuality,
    quality: confirmed.height ? `${confirmed.height}p` : "Unmeasured",
    qualityDisplay: confirmed.height
      ? streamQualityDisplay(stream)
      : advertisedQuality
        ? `${advertisedQuality} advertised · unverified`
        : "Resolution unverified",
    qualityGrade: confirmed.height ? qualityGrade({ ...stream, estimatedSizeBytes }) : "Unverified",
    qualityEvidence: confirmed.evidence,
    confirmedWidth: confirmed.width,
    confirmedHeight: confirmed.height,
    confirmedPixels: confirmed.pixels,
    availabilityStatus: stream.availabilityStatus || stream.availability || "Unverified",
  };
  if (bandwidth) copy.bandwidthMbps = Number((bandwidth / 1_000_000).toFixed(2));
  if (estimatedSizeBytes) copy.estimatedSizeBytes = estimatedSizeBytes;
  if (!copy.contentLength && estimatedSizeBytes) copy.estimatedSizeBytes = estimatedSizeBytes;
  copy.rankScore = streamRankScore(copy);
  return copy;
}

/** Probe direct-file sizes, retain uncertain sources, grade everything, and sort best-first. */
export async function rankStreams(streams, { verifiedOnly = false } = {}) {
  const candidates = streams.filter((stream) => {
    if (!isCompatibleStream(stream)) return false;
    if (verifiedOnly && (stream.availabilityStatus !== "Verified" ||
      /\b(?:trailer|cam(?:rip)?|telesync|screener|hdcam(?:rip)?|hdts|workprint)\b/i.test(streamDescriptor(stream)) ||
      (isFileStream(stream) && contentLength(stream) > 0 && contentLength(stream) < 10 * 1024 * 1024))) return false;
    try {
      const url = new URL(stream.url);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  });
  const sizeCandidates = [...candidates]
    .filter((stream) => !verifiedOnly && isFileStream(stream) && !contentLength(stream))
    .sort(compareStreamQuality)
    .slice(0, MAX_HEAD_PROBES);

  await Promise.all(
    sizeCandidates.map(async (stream) => {
      const length = await headContentLength(stream);
      if (length) stream.contentLength = length;
    }),
  );

  return candidates.map(describeStream).sort(compareStreamQuality);
}

/** Keep a wider list in Stremio; poor/unknown sources are graded and pushed down, not hidden. */
export async function prepareStremioStreams(streams, limit = MAX_RETURNED_STREAMS) {
  const ranked = await rankStreams(streams);
  const cap = Math.min(MAX_RETURNED_STREAMS, Math.max(1, Number(limit) || MAX_RETURNED_STREAMS));
  return ranked.slice(0, cap);
}
