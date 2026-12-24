// vidup.to is a white label of the VidFast player (identical bundle layout, obfuscated
// VM and API shape, own domain/deploy path), so it reuses the sandboxed-player
// extractor from vidfast.js.
import { vidfastFamilyExtract } from "./vidfast.js";

export async function vidupExtract(type, tmdbId, season, episode) {
  return vidfastFamilyExtract({ base: "https://vidup.to", id: "vidup", name: "VidUp" }, type, tmdbId, season, episode);
}
