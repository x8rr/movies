import { RotatingKey, fetchPageScripts, stringLiterals } from "./keys.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SITE = "https://vidnest.fun";
const API = "https://promox.vidnest.fun";
// Key baked into the vidnest.fun player bundle (module "decryptCipherResponse"), declared
// right before the API host literal. Other token-like literals are tried after that one.
const SECRET = new RotatingKey({
  name: "vidnest",
  env: "VIDNEST_SECRET",
  fallback: "K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2",
  discover: async () => {
    const code = (await fetchPageScripts(SITE + "/movie/550")).join("\n");
    const host = API.replace(/[.\/]/g, "\\$&");
    const near = [...code.matchAll(new RegExp(`=["'\`]([^"'\`]{16,128})["'\`],\\w+=["'\`]${host}["'\`]`, "g"))].map((m) => m[1]);
    return [...near, ...stringLiterals(code, "[A-Za-z0-9_-]{32,64}")];
  },
});
// primesrc servers may return relative "/hls/..." paths that the player prefixes with one of these.
const PRIMESRC_HOSTS = [2, 3, 4, 5, 6, 9, 10, 11, 14].map((n) => `https://vidrift-cf.earn-${n}.workers.dev`);
const TIMEOUT = 10000;

// server key -> backend path segment and query. Skipped: "hexa" is a VidLink proxy (VidLink has
// its own provider), and "alfa" (primesrc?embed=voe) signs its CDN links for the address of
// the worker that fetched them, so segments and init files 403 at random.
const SERVERS = {
  catflix: ["yflix"],
  filxer: ["rogflix"],
  gama: ["vidzee"],
  lamda: ["ophim"],
  beta: ["flixhq"],
  prime: ["primesrc", "embed=luluvdoo"],
  ophim: ["primesrc", "embed=vidara"],
  zeta: ["nextgencloudfabric"],
  sigma: ["hollymoviehd"],
  delta: ["allmovies"],
};

function b64url(s) {
  let t = s.replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  return Buffer.from(t, "base64");
}

async function decrypt(j) {
  if (!(j && j.v === 2 && j.d)) return j;
  const buf = b64url(j.d);
  const out = await SECRET.use(async (secret) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${j.n}|${secret}`));
    const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["decrypt"]);
    return crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.subarray(0, 12) }, key, buf.subarray(12));
  });
  const text = new TextDecoder().decode(out);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function api(path, query) {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  const resp = await fetch(`${API}${path}?${query ? query + "&" : ""}_n=${nonce}`, {
    headers: { "User-Agent": UA, Referer: SITE + "/", Origin: SITE },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!resp.ok) throw new Error(String(resp.status));
  return decrypt(await resp.json());
}

function pickHeaders(h) {
  if (!h || typeof h !== "object") return undefined;
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    const key = k.trim();
    if (/^(referer|origin)$/i.test(key)) out[key[0].toUpperCase() + key.slice(1).toLowerCase()] = String(v).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function quality(q) {
  const m = /(\d{3,4})p?/i.exec(q || "");
  return m ? m[1] + "p" : undefined;
}

function mk(server, url, { type, q, headers, label } = {}) {
  const s = {
    url: url.trim().replace(/\s+/g, ""),
    type: type === "mp4" ? "file" : "hls",
    provider: "vidnest",
    providerName: `VidNest ${server[0].toUpperCase()}${server.slice(1)}${label ? ` (${label})` : ""}`,
  };
  const qq = quality(q);
  if (qq) s.quality = qq;
  if (headers) s.headers = headers;
  return s;
}

// prime and ophim are the same primesrc backend with a different embed host.
const primesrc = (server) => (d) =>
  (d?.sources || [])
    .filter((s) => s?.url)
    .map((s, i) =>
      mk(server, /^https?:\/\//.test(s.url) ? s.url : PRIMESRC_HOSTS[i % PRIMESRC_HOSTS.length] + s.url, {
        type: s.type,
        q: s.quality,
      }),
    );

// Each handler mirrors the matching branch in the vidnest.fun player.
const HANDLERS = {
  catflix: (d) => (d?.url ? [mk("catflix", d.url, { headers: pickHeaders(d.headers) })] : []),
  filxer: (d) => (d?.url ? [mk("filxer", d.url)] : []),
  gama: (d) =>
    (d?.streams || [])
      .filter((s) => s?.url)
      .map((s) => mk("gama", s.url, { type: s.type, q: s.quality, headers: pickHeaders(s.headers), label: s.language })),
  lamda: (d) =>
    (d?.streams || [])
      .filter((s) => s?.url)
      .map((s) => mk("lamda", s.url, { type: s.type, q: s.quality, headers: pickHeaders(s.headers) })),
  beta: (d) => (d?.status === "success" && d.url ? [mk("beta", d.url, { type: d.type, q: d.quality })] : []),
  prime: primesrc("prime"),
  ophim: primesrc("ophim"),
  zeta: (d) =>
    (d?.streams || [])
      .filter((s) => s?.url)
      .map((s) => mk("zeta", s.url, { type: s.type, q: s.quality, headers: pickHeaders(s.headers), label: s.language })),
  sigma: (d) =>
    (d?.streams || [])
      .filter((s) => s?.url && s.type === "hls" && s.language === "GS-25")
      .map((s) => mk("sigma", s.url, { headers: pickHeaders(s.headers) })),
  delta: (d) =>
    (d?.streams || [])
      .filter((s) => s?.url)
      .map((s) => mk("delta", s.url, { type: s.type, headers: pickHeaders(s.headers), label: s.language })),
};

export async function vidnestExtract(type, tmdbId, season, episode) {
  try {
    const isTV = type !== "movie";
    const failed = [];
    const jobs = Object.entries(SERVERS).map(async ([server, [seg, query]]) => {
      const path = isTV ? `/${seg}/tv/${tmdbId}/${season}/${episode}` : `/${seg}/movie/${tmdbId}`;
      try {
        return HANDLERS[server](await api(path, query));
      } catch (e) {
        failed.push(`${server} ${e.message}`);
        return [];
      }
    });
    // some servers hand back embed-page URLs; the shared liveness check drops the other duds
    const streams = (await Promise.all(jobs)).flat().filter((s) => !/\/embed[./]/.test(s.url));
    // single servers are often down; only worth a line when none of them delivered
    if (!streams.length) console.log("[vidnest] error: no streams;", failed.join(", ") || "all servers empty");
    return streams;
  } catch (e) {
    console.log("[vidnest] error:", e.message);
    return [];
  }
}
