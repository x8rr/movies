const BASE = "https://api.tmdb.org/3";

export async function tmdb(path, params = {}) {
  const key = process.env.TMDB_API_KEY;
  const token = process.env.TMDB_ACCESS_TOKEN;
  if (!key && !token) throw new Error("TMDB_API_KEY or TMDB_ACCESS_TOKEN not set");

  const url = new URL(BASE + path);
  if (!token) url.searchParams.set("api_key", key);
  for (const [k, v] of Object.entries(params)) {
    if (v != null) url.searchParams.set(k, v);
  }

  const res = await fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`TMDB ${res.status}: ${body}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
