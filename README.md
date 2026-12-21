# Movies

> [!CAUTION]
> **This server executes JavaScript and WebAssembly obtained from third-party streaming sites.** Some provider extractors run remote player code in `node:vm`; `node:vm` is **not** a security boundary. Compromised or malicious code could access the process environment (including the TMDB key), files, network, and child processes. Run the service in a locked-down container, not as root on a host you care about, and do not place unrelated secrets in its environment. The supplied Docker Compose configuration uses a non-root user, a read-only filesystem, dropped capabilities, and `no-new-privileges` as defense in depth.

A lightweight self-hosted movie streaming API with a web UI and a stream-only [Stremio](https://www.stremio.com/) addon. It scrapes stream URLs from embed providers and the working [p-stream](https://github.com/movie-web-rip/pstream-providers) sources. Outbound requests are pinned to IPv4 because some hosts bind playback tokens to the requester's IP.

## Source discovery and playback

- VidFast, VidLink, and Lookmovie (when supplied by an enabled extractor) receive a 500 ms probe head start before fallbacks run concurrently. This order is only a tie-breaker: a confirmed higher-resolution fallback always outranks a preferred lower-resolution source.
- HLS checks inspect master playlists and probe high-quality variants first, trying another variant when the advertised one is definitely dead. The proxy rewrites child playlists, segments, keys, and initialization maps, preserving same-host signed query parameters and provider headers.
- Clearly dead sources are removed. Sources with missing metadata or transient probe failures remain available and are marked **Unverified**.
- Ranking uses **confirmed dimensions first**: decoded browser pixels, then HLS resolution whose child playlist and media segment passed probing, followed by evidence strength, availability, bitrate/grade, and finally provider preference. Plain `quality: "1080p"` labels, provider names, filenames, and unverified variant metadata contribute no confirmed height or pixels. Unmeasured sources remain available but cannot outrank confirmed higher-quality sources.
- Results expose `confirmedWidth`, `confirmedHeight`, `confirmedPixels`, and `qualityEvidence` alongside the advertised metadata. HLS labels distinguish a higher advertised master-playlist resolution from the highest variant that passed the playlist/segment probe. After playback starts, a client can report actual decoded dimensions through the observation endpoint; an upscale can still have large dimensions, so these checks do not claim perceptual quality.
- Low-resolution and CAM/TS-labeled sources are retained but ranked lower. Small files labeled 4K are also retained and penalized rather than silently discarded.
- The web player automatically tries the next ranked source after a playback error or startup timeout. Stremio receives up to 32 ranked streams.
- The Titan OS Dolby Vision compatibility rule remains: Dolby Vision streams without an HDR10-compatible fallback are excluded.

A **Verified** status means the service passed a bounded playlist/segment or direct-file probe. Playback still depends on the specific client, codecs, bandwidth, and later media segments; an HLS source can fail after its initial check.

## Requirements and setup

The project uses [Bun](https://bun.sh/). A TMDB API key is required.

```sh
cp .env.example .env
# Add TMDB_API_KEY to .env
bun install
bun start
```

The service listens on port `3000` by default and binds to `0.0.0.0`. Set `PORT` to change the port. For deployments, set `PUBLIC_URL` to the public origin (for example, `https://movies.example.com`) so Stremio playback URLs point back to this service. Railway's `RAILWAY_PUBLIC_DOMAIN` is detected automatically. Railway can build the included Dockerfile directly; it honors the assigned `PORT`, runs as the non-root `bun` user, and has a container health check for `/healthz`. If configuring Railway's own health check, use `/healthz`. The app's stream cache is in memory and does not need a persistent volume.

To use the hardened container configuration:

```sh
docker compose up -d
```

## Stremio addon

Install the addon in Stremio using:

```text
https://<your-public-domain>/manifest.json
```

The addon provides streams only; browse titles with Stremio's built-in Cinemeta catalog or another catalog addon. It accepts IMDb IDs (`tt...`) and `tmdb:<id>` IDs. Series episodes use IDs such as `tt1234567:1:2`.

## HTTP API

### Streams and playback

- `GET /api/stream/movie/:tmdbId` — scrape, grade, and rank movie streams.
- `GET /api/stream/tv/:tmdbId/:season/:episode` — scrape, grade, and rank episode streams.
- `POST /api/stream/observation` — merge browser `videoWidth`/`videoHeight` evidence into an existing cached stream. Unknown URLs and invalid dimensions are rejected.
- `GET /api/proxy?url=&headers=` — CORS playback proxy; rewrites HLS child references, forwards provider headers, and supports byte ranges for direct files.
- `GET /api/sources` — list enabled scraping providers.
- `GET /manifest.json` — Stremio addon manifest.
- `GET /stream/:type/:id.json` — Stremio stream handler.
- `GET /healthz` — health check.

### TMDB metadata

- `GET /api/search/:type?query=` — search (`movie`, `tv`, or `multi`).
- `GET /api/trending/:type/:window` — trending titles (`all`, `movie`, or `tv`; `day` or `week`).
- `GET /api/movie/:id` — movie details.
- `GET /api/tv/:id` — show details.
- `GET /api/tv/:id/season/:season` — season episodes.

Stream discovery has a bounded response time and may return a partial set if providers are slow. Provider URLs may expire; the service keeps a short in-memory cache, while Stremio stream responses are not cached by the addon.
