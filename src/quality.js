const KNOWN_HEIGHTS = new Set([240, 360, 480, 540, 576, 720, 900, 960, 1080, 1440, 1600, 1800, 2160, 4320]);
const QUALITY_ALIASES = [
  [/\b(?:8k|4320p?)\b/i, 4320],
  [/\b(?:4k|uhd)\b/i, 2160],
  [/\b(?:2k|qhd)\b/i, 1440],
  [/\b(?:fhd|full[\s_-]*hd)\b/i, 1080],
  [/\bhd\b/i, 720],
  [/\bsd\b/i, 480],
];

function isPlausibleVideoHeight(height) {
  return Number.isInteger(height) && height >= 144 && height <= 4320;
}

function qualityUrlHints(stream) {
  try {
    const url = new URL(stream?.url);
    const hints = [decodeURIComponent(url.pathname.split("/").at(-1) || "")];
    for (const [key, value] of url.searchParams) {
      if (/^(?:quality|resolution|res|height|video[_-]?quality|q|file[_-]?name|filename|file)$/i.test(key)) hints.push(value);
    }
    return hints;
  } catch {
    return [];
  }
}

export function qualityHeight(value) {
  if (value == null) return 0;
  if (typeof value === "number") return KNOWN_HEIGHTS.has(value) ? value : 0;
  const text = String(value).trim();
  for (const [pattern, height] of QUALITY_ALIASES) {
    if (pattern.test(text)) return height;
  }

  // Prefer the vertical component in dimensions, including uncommon encodes like 1280x800.
  const dimensions = text.match(/\b\d{3,5}\s*x\s*(\d{3,4})\b/i);
  if (dimensions) {
    const height = Number(dimensions[1]);
    if (isPlausibleVideoHeight(height)) return height;
  }

  // Explicit p/i suffixes are strong quality hints even for non-standard heights.
  for (const match of text.matchAll(/(?:^|[^\d])(\d{3,4})\s*[pi](?=$|[^a-z0-9])/gi)) {
    const height = Number(match[1]);
    if (isPlausibleVideoHeight(height)) return height;
  }

  // Bare numbers are ambiguous (often years or IDs), so accept only standard heights.
  for (const match of text.matchAll(/(?:^|[^\d])(\d{3,4})(?=$|[^\d])/gi)) {
    const height = Number(match[1]);
    if (KNOWN_HEIGHTS.has(height)) return height;
  }
  return 0;
}

export function qualityLabel(value) {
  const height = qualityHeight(value);
  return height ? `${height}p` : null;
}

export function streamQualityHeight(stream) {
  const verifiedHeight = qualityHeight(stream?.verifiedQuality);
  if (stream?.type === "hls" && verifiedHeight) return verifiedHeight;

  const variants = stream?.workingHlsVariants || stream?.hlsVariants;
  const variantHeight = Array.isArray(variants)
    ? Math.max(
        0,
        ...variants.map((variant) => {
          const labelHeight = qualityHeight(variant?.quality || variant?.resolution);
          const numericHeight = Number(variant?.height);
          return labelHeight || (isPlausibleVideoHeight(numericHeight) ? numericHeight : 0);
        }),
      )
    : 0;
  return Math.max(
    variantHeight,
    0,
    ...[
      stream?.verifiedQuality,
      stream?.quality,
      stream?.resolution,
      stream?.videoResolution,
      stream?.providerName,
      stream?.name,
      stream?.title,
      stream?.description,
      stream?.label,
      stream?.fileName,
      stream?.filename,
      stream?.hlsMetadata,
      ...qualityUrlHints(stream),
    ].map(qualityHeight),
  );
}

/**
 * Resolution evidence strong enough for ranking. Provider labels, filenames and
 * unverified variant metadata are deliberately excluded. HLS evidence is set only
 * after a child playlist and a real media segment pass probeStream().
 */
export function confirmedQualityDimensions(stream) {
  const decodedWidth = Number(stream?.decodedWidth || stream?.actualWidth) || 0;
  const decodedHeight = Number(stream?.decodedHeight || stream?.actualHeight) || 0;
  const validDimensions = (width, height) =>
    Number.isInteger(width) && Number.isInteger(height) &&
    width >= 16 && height >= 16 && width <= 16384 && height <= 16384;

  if (stream?.qualityEvidence === "decoded" && validDimensions(decodedWidth, decodedHeight)) {
    return {
      width: decodedWidth,
      height: decodedHeight,
      pixels: decodedWidth * decodedHeight,
      evidence: "decoded",
    };
  }

  const available = String(stream?.availabilityStatus || "").toLowerCase() === "verified";
  const height = qualityHeight(stream?.verifiedQuality);
  if (stream?.type === "hls" && available && height) {
    const variants = Array.isArray(stream?.workingHlsVariants) ? stream.workingHlsVariants : [];
    const variant = [...variants]
      .filter((item) => !qualityHeight(item?.quality) || qualityHeight(item.quality) === height)
      .sort((a, b) => (Number(b?.width) * Number(b?.height)) - (Number(a?.width) * Number(a?.height)))[0];
    const width = Number(variant?.width) || 0;
    return {
      width,
      height,
      pixels: width > 0 ? width * height : 0,
      evidence: "hls-segment",
    };
  }

  return { width: 0, height: 0, pixels: 0, evidence: "unverified" };
}

export function confirmedQualityHeight(stream) {
  return confirmedQualityDimensions(stream).height;
}

export function confirmedQualityPixels(stream) {
  return confirmedQualityDimensions(stream).pixels;
}

export function qualityEvidenceRank(stream) {
  return confirmedQualityDimensions(stream).evidence === "decoded" ? 2 :
    confirmedQualityDimensions(stream).evidence === "hls-segment" ? 1 : 0;
}

export function availabilityRank(stream) {
  const status = String(stream?.availabilityStatus || "").toLowerCase();
  if (["verified", "working", "playable"].includes(status)) return 2;
  if (["broken", "failed", "unavailable"].includes(status)) return 0;
  return 1;
}

/** Preferred providers break ties only; they can never outrank confirmed pixels. */
export function preferredProviderRank(stream) {
  const provider = `${stream?.providerName || stream?.name || ""} ${stream?.provider || stream?.id || ""}`
    .toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/vidfast|vidcore|vidup/.test(provider)) return 0;
  if (/vidlink/.test(provider)) return 1;
  if (/lookmovie/.test(provider)) return 2;
  return 100;
}

export function streamQualityLabel(stream) {
  const height = streamQualityHeight(stream);
  return height ? `${height}p` : null;
}

const MISSING_QUALITY = /^(?:unknown|n\/?a|none|not reported|quality unknown|resolution unknown)$/i;

function advertisedHlsHeight(stream) {
  const variants = Array.isArray(stream?.hlsVariants) ? stream.hlsVariants : [];
  return Math.max(
    0,
    qualityHeight(stream?.quality),
    qualityHeight(stream?.resolution),
    qualityHeight(stream?.hlsMetadata),
    ...variants.map((variant) => {
      const labelHeight = qualityHeight(variant?.quality || variant?.resolution);
      const numericHeight = Number(variant?.height);
      return labelHeight || (isPlausibleVideoHeight(numericHeight) ? numericHeight : 0);
    }),
  );
}

/** User-facing fallback that does not pretend a missing resolution was measured. */
export function streamQualityDisplay(stream) {
  if (stream?.type === "hls") {
    const verifiedHeight = qualityHeight(stream?.verifiedQuality);
    const advertisedHeight = advertisedHlsHeight(stream);
    if (verifiedHeight && advertisedHeight > verifiedHeight) {
      return `${advertisedHeight}p advertised · ${verifiedHeight}p probe-verified`;
    }
  }

  const resolution = streamQualityLabel(stream);
  if (resolution) return resolution;

  const raw = String(stream?.quality || "").trim();
  if (raw && !MISSING_QUALITY.test(raw)) return raw;

  const variants = stream?.workingHlsVariants || stream?.hlsVariants;
  if (stream?.type === "hls" && Array.isArray(variants) && variants.length > 1) return "Adaptive";
  return "Resolution not reported";
}

function parseHlsAttributes(raw) {
  const attributes = {};
  for (const match of String(raw).matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
    attributes[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, "");
  }
  return attributes;
}

/** Parse HLS master variants and media-playlist duration without assuming an extension. */
export function hlsPlaylistInfo(playlist) {
  const lines = String(playlist).replace(/^\uFEFF/, "").split(/\r?\n/);
  const variants = [];
  const metadata = [];
  let durationSeconds = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const streamInf = line.match(/^#EXT-X-STREAM-INF:(.*)$/i);
    if (streamInf) {
      const attributes = parseHlsAttributes(streamInf[1]);
      let uri;
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim();
        if (!candidate) continue;
        if (candidate.startsWith("#")) continue;
        uri = candidate;
        break;
      }

      const resolution = attributes.RESOLUTION?.match(/^(\d+)\s*x\s*(\d+)$/i);
      const height = Number(resolution?.[2]) || 0;
      const bandwidth = Number(attributes["AVERAGE-BANDWIDTH"] || attributes.BANDWIDTH) || 0;
      const variant = {
        uri,
        width: Number(resolution?.[1]) || 0,
        height,
        quality: isPlausibleVideoHeight(height) ? `${height}p` : null,
        bandwidth: bandwidth || null,
        averageBandwidth: Number(attributes["AVERAGE-BANDWIDTH"]) || null,
        codecs: attributes.CODECS || null,
        videoRange: attributes["VIDEO-RANGE"] || null,
        frameRate: Number(attributes["FRAME-RATE"]) || null,
        audioGroup: attributes.AUDIO || null,
        attributes,
      };
      variants.push(variant);
      metadata.push(streamInf[1]);
      continue;
    }

    const extinf = line.match(/^#EXTINF:([\d.]+)/i);
    if (extinf) durationSeconds += Number(extinf[1]) || 0;
  }

  const best = [...variants].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth)[0];
  return {
    quality: best?.quality || null,
    bandwidth: best?.bandwidth || null,
    averageBandwidth: best?.averageBandwidth || null,
    codecs: best?.codecs || null,
    videoRange: best?.videoRange || null,
    frameRate: best?.frameRate || null,
    audioGroup: best?.audioGroup || null,
    metadata: metadata.join(" "),
    variants,
    durationSeconds: durationSeconds || null,
    isMaster: variants.length > 0,
    hasEndList: lines.some((line) => /^\s*#EXT-X-ENDLIST\s*$/i.test(line)),
  };
}

export function hlsQualityLabel(playlist) {
  return hlsPlaylistInfo(playlist).quality;
}

export function sortStreamsByQuality(streams) {
  return [...streams].sort((a, b) => streamQualityHeight(b) - streamQualityHeight(a));
}

const BAD_RELEASE_LABEL = /\b(?:cam(?:rip)?|telesync|ts|screener|hdcam(?:rip)?|hdts)\b/i;

const HLS_BITRATE_THRESHOLDS = [
  [2160, [22, 10, 4]],
  [1440, [14, 7, 3]],
  [1080, [12, 6, 2.5]],
  [720, [6, 3, 1.2]],
  [0, [4, 2, 0.8]],
];
const FILE_SIZE_THRESHOLDS_GB = [
  [2160, [18, 8, 3]],
  [1440, [10, 5, 2]],
  [1080, [7, 3, 1]],
  [720, [3, 1.2, 0.4]],
  [0, [4, 1.5, 0.5]],
];

function thresholdsFor(height, table) {
  return table.find(([minHeight]) => height >= minHeight)?.[1] || table.at(-1)[1];
}

function tier(value, thresholds) {
  if (value >= thresholds[0]) return "Excellent";
  if (value >= thresholds[1]) return "Good";
  if (value >= thresholds[2]) return "Medium";
  return "Bad";
}

/** Heuristic source-quality grade; it cannot replace inspecting the actual encode. */
export function qualityGrade(stream) {
  const height = streamQualityHeight(stream);
  const descriptor = [stream?.quality, stream?.resolution, stream?.title, stream?.name, stream?.providerName]
    .filter(Boolean)
    .join(" ");
  if ((height > 0 && height <= 480) || BAD_RELEASE_LABEL.test(descriptor)) return "Bad";

  const bandwidth = Number(stream?.verifiedBandwidth || stream?.averageBandwidth || stream?.bandwidth || stream?.bitrate) || 0;
  if (bandwidth > 0) {
    return tier(bandwidth / 1_000_000, thresholdsFor(height, HLS_BITRATE_THRESHOLDS));
  }

  const sizeBytes = Number(stream?.contentLength || stream?.estimatedSizeBytes) || 0;
  if (sizeBytes > 0) {
    return tier(sizeBytes / (1024 ** 3), thresholdsFor(height, FILE_SIZE_THRESHOLDS_GB));
  }

  // Keep sources with missing metadata. Their grade is deliberately conservative,
  // rather than pretending an unreported bitrate or size is high quality.
  if (height === 0) return "Medium";
  return height >= 720 ? "Medium" : "Bad";
}

export function qualityGradeValue(grade) {
  return ({ Bad: 0, Medium: 1, Good: 2, Excellent: 3 })[grade] ?? 1;
}

export function streamBandwidthMbps(stream) {
  const value = Number(stream?.verifiedBandwidth || stream?.averageBandwidth || stream?.bandwidth || stream?.bitrate);
  return Number.isFinite(value) && value > 0 ? value / 1_000_000 : null;
}

export function streamSizeBytes(stream) {
  const value = Number(stream?.contentLength || stream?.estimatedSizeBytes);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function estimateHlsSizeBytes(bandwidthBitsPerSecond, durationSeconds) {
  const bandwidth = Number(bandwidthBitsPerSecond);
  const duration = Number(durationSeconds);
  if (!Number.isFinite(bandwidth) || bandwidth <= 0 || !Number.isFinite(duration) || duration <= 0) return null;
  // Include a modest 4% allowance for audio/container overhead when the advertised
  // bandwidth describes the video variant rather than the complete mux.
  return Math.round((bandwidth * duration * 1.04) / 8);
}
