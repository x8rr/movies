// Read rendition metadata from the same master playlist the player will open.
export function manifestTracks(text) {
  const tracks = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const fields = Object.fromEntries(Array.from(
      line.slice(13).matchAll(/(?:^|,)([\w-]+)=(?:"([^"]*)"|([^,]*))/g),
      ([, key, quoted, plain]) => [key, quoted ?? plain],
    ));
    if (!["AUDIO", "SUBTITLES", "CLOSED-CAPTIONS"].includes(fields.TYPE)) continue;
    tracks.push({ type: fields.TYPE, group: fields["GROUP-ID"], name: fields.NAME, language: fields.LANGUAGE });
  }
  return tracks;
}

export function sourceCaptions(data, source, base) {
  const files = new Map();
  for (const list of [source.tracks, source.subtitles, source.captions, data.tracks, data.subtitles, data.captions]) {
    if (!Array.isArray(list)) continue;
    for (const track of list) {
      const ref = track?.file || track?.url || track?.src;
      if (typeof ref !== "string" || !ref || (track.kind && !/^(subtitles|captions)$/i.test(track.kind))) continue;
      let url;
      try { url = new URL(ref, base); } catch { continue; }
      if (!/^https?:$/.test(url.protocol)) continue;
      const type = /\.srt$/i.test(url.pathname) || track.type === "srt" ? "srt" : "vtt";
      if (!files.has(url.href)) files.set(url.href, { url: url.href, type, language: track.label || track.language || track.lang || track.srclang });
    }
  }
  return [...files.values()];
}
