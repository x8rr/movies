import vm from "node:vm";
import { Window } from "happy-dom";

// vidfast.vc (vidfast.pro redirects here) and its white label vidup.to run the same
// player. The server list and stream URLs come from encrypted POST
// /<deploy-path>/... calls (per-request ECDH keys, everything inside an obfuscated
// bytecode VM that lives in the player React component's effects). Rather than chase
// per-deploy protocols, we run the site's own player module in a happy-dom sandbox
// with a tiny fake React, select each server in turn, and pick the decrypted stream
// objects out of the component's hooks.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SERVER_TIMEOUT = 7000;
// whole extraction (page + chunks + sandbox + server loop; the server list takes ~5s,
// the first stream ~3s more, later ones <1s each). providers.js gives the
// vidfast -> vidup chain 18s in total, liveness checks included.
const TOTAL_TIMEOUT = 12000;

const scriptCache = new Map(); // chunk URL -> Promise<vm.Script>

function getScript(url) {
  if (!scriptCache.has(url)) {
    const p = fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TOTAL_TIMEOUT) })
      .then((r) => {
        if (!r.ok) throw new Error("chunk " + r.status);
        return r.text();
      })
      .then((code) => new vm.Script(code, { filename: url }));
    p.catch(() => scriptCache.delete(url));
    scriptCache.set(url, p);
    if (scriptCache.size > 60) scriptCache.delete(scriptCache.keys().next().value);
  }
  return scriptCache.get(url);
}

// React flight rows are `<id>:<json>\n`, except text rows `<id>:T<hex byte length>,<text>`
// which run for exactly that many bytes (newlines included) with no terminator.
function flightRows(flight) {
  const buf = Buffer.from(flight);
  const rows = new Map();
  for (let i = 0; i < buf.length; ) {
    const colon = buf.indexOf(":", i);
    if (colon < 0) break;
    const id = buf.toString("utf8", i, colon);
    i = colon + 1;
    if (buf[i] === 0x54 /* T */) {
      const comma = buf.indexOf(",", i);
      i = comma + 1 + parseInt(buf.toString("utf8", colon + 2, comma), 16);
    } else {
      let end = buf.indexOf("\n", i);
      if (end < 0) end = buf.length;
      rows.set(id, buf.toString("utf8", i, end));
      i = end + 1;
    }
  }
  return rows;
}

function parsePage(html) {
  let flight = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try {
      flight += JSON.parse(m[1]);
    } catch {}
  }
  const rows = flightRows(flight);
  // the player element: ["$","$L<ref>",null,{ en, ... }], possibly nested among siblings
  let element;
  const find = (node) => {
    if (element || !node || typeof node !== "object") return;
    if (Array.isArray(node) && node[0] === "$" && typeof node[3]?.en === "string") element = node;
    else for (const child of Object.values(node)) find(child);
  };
  for (const row of rows.values()) if (row.includes('"en":"')) find(JSON.parse(row));
  if (!element) throw new Error("no player props");
  const [, ref, , props] = element;
  for (const k of Object.keys(props)) if (props[k] === "$undefined") props[k] = undefined;
  const modRow = rows.get(ref.slice(2));
  if (!modRow?.startsWith("I[")) throw new Error("no player module ref");
  const modId = JSON.parse(modRow.slice(1))[0];
  const srcs = [...new Set([...html.matchAll(/src="(\/_next\/static\/chunks\/[^"]+\.js)"/g)].map((m) => m[1]))];
  const chunks = srcs.filter((c) => !/\/(webpack|main-app|polyfills)-/.test(c));
  const runtime = srcs.find((c) => /\/webpack-/.test(c));
  return { props, modId, chunks, runtime };
}

// The page module is a next/dynamic switch over ~20 player builds keyed by the
// per-request `artifact` prop, each loaded from its own async chunk set. Pull the
// chunk ids and module id of the requested loader out of the module source.
function playerBuild(src, artifact) {
  const loaders =
    /([\w-]+)"?:(?:\w+\(\)|\(0,\w+\.default\))\(\(\)=>Promise\.all\(\[([^\]]*)\]\)\.then\(\w+\.bind\(\w+,(\d+)\)\)/g;
  for (const [, key, ids, mod] of src.matchAll(loaders)) {
    if (key === artifact) return { chunks: [...ids.matchAll(/\.e\((\d+)\)/g)].map((c) => Number(c[1])), mod: Number(mod) };
  }
  throw new Error("player build not found");
}

const chunkNamers = new Map(); // webpack runtime URL -> Promise<(chunkId) => path>

// The runtime's `__webpack_require__.u` maps an async chunk id to its file name.
function chunkNamer(url) {
  if (!chunkNamers.has(url)) {
    const p = fetch(url, { headers: { "User-Agent": UA } })
      .then((r) => {
        if (!r.ok) throw new Error("runtime " + r.status);
        return r.text();
      })
      .then((code) => {
        const m = /\b(\w+)\.u=(\w+)=>(.+?),\1\.miniCssF=/.exec(code);
        if (!m) throw new Error("chunk namer not found");
        return vm.runInNewContext(`(${m[2]})=>${m[3]}`, {}, { timeout: 1000 });
      });
    p.catch(() => chunkNamers.delete(url));
    chunkNamers.set(url, p);
    if (chunkNamers.size > 6) chunkNamers.delete(chunkNamers.keys().next().value);
  }
  return chunkNamers.get(url);
}

function nativeLike(name) {
  // bound functions stringify as "[native code]"; the player's anti-devtools check
  // requires console.table/clear to look native and be fast.
  return Object.defineProperty(function () {}.bind(null), "name", { value: name });
}

// The player's chunks patch SubtleCrypto.prototype; handed the host's, that would
// rewrite WebCrypto for the whole server. Give each sandbox its own objects (bound
// functions still pass the player's "[native code]" checks).
function sandboxCrypto() {
  class SubtleCrypto {}
  const proto = Object.getPrototypeOf(crypto.subtle);
  for (const k of Object.getOwnPropertyNames(proto)) {
    if (k !== "constructor") SubtleCrypto.prototype[k] = proto[k].bind(crypto.subtle);
  }
  return {
    SubtleCrypto,
    crypto: {
      subtle: new SubtleCrypto(),
      getRandomValues: crypto.getRandomValues.bind(crypto),
      randomUUID: crypto.randomUUID.bind(crypto),
    },
  };
}

function makeFakeReact(win, onChange) {
  const st = { hooks: [], i: 0, effects: [] };
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((x, i) => !Object.is(x, b[i]));
  const R = {
    useState(init) {
      const i = st.i++;
      if (!(i in st.hooks)) st.hooks[i] = { v: typeof init === "function" ? init() : init, state: true };
      const h = st.hooks[i];
      if (!h.set)
        h.set = (nv) => {
          const v = typeof nv === "function" ? nv(h.v) : nv;
          if (!Object.is(v, h.v)) {
            h.v = v;
            onChange();
          }
        };
      return [h.v, h.set];
    },
    useReducer(red, init, f) {
      const [s, set] = R.useState(f ? () => f(init) : init);
      return [s, (a) => set((p) => red(p, a))];
    },
    useRef(init) {
      const i = st.i++;
      if (!(i in st.hooks)) st.hooks[i] = { current: init };
      return st.hooks[i];
    },
    useMemo(f, d) {
      const i = st.i++;
      if (!st.hooks[i] || changed(st.hooks[i].d, d)) st.hooks[i] = { v: f(), d };
      return st.hooks[i].v;
    },
    useCallback: (f, d) => R.useMemo(() => f, d),
    useEffect(f, d) {
      const i = st.i++;
      const old = st.hooks[i];
      if (old && !changed(old.d, d)) return;
      st.hooks[i] = { d };
      st.effects.push(() => {
        try {
          old?.c?.();
        } catch {}
        try {
          const c = f();
          st.hooks[i].c = typeof c === "function" ? c : null;
        } catch {}
      });
    },
    useContext: () => undefined,
    useId: () => ":r0:",
    useSyncExternalStore: (_s, get) => get(),
    useTransition: () => [false, (f) => f()],
    useDeferredValue: (v) => v,
    useImperativeHandle() {},
    useDebugValue() {},
    useInsertionEffect() {},
    createContext: (v) => ({ Provider: () => null, Consumer: () => null, _currentValue: v }),
    forwardRef: (f) => f,
    memo: (f) => f,
    lazy: (f) => f,
    createElement: (type, props) => hostRef(type, props),
    cloneElement: () => null,
    isValidElement: () => false,
    startTransition: (f) => f(),
    Children: { map: () => [], forEach() {}, toArray: () => [], count: () => 0, only: (x) => x },
    Fragment: "f",
    Suspense: "s",
    Component: class {},
    PureComponent: class {},
  };
  R.useLayoutEffect = R.useEffect;
  // Nothing is rendered, but refs on host elements (the <video> above all) must still be
  // attached before effects run, as React would. Other refs have to stay empty: the
  // player lazily creates its protocol client into one.
  // Components with a ref are taken to forward it to a DOM node (MUI's
  // `<Box component="video">`, sliders, buttons).
  const attached = new WeakSet();
  function hostRef(type, props) {
    const ref = props?.ref;
    if (ref && !attached.has(ref)) {
      const tag = typeof type === "string" ? type : typeof props.component === "string" ? props.component : "div";
      attached.add(ref);
      const el = win.document.body.appendChild(win.document.createElement(tag));
      if (typeof ref === "function") ref(el);
      else ref.current = el;
    }
    return null;
  }
  return { R, JSX: { jsx: hostRef, jsxs: hostRef, Fragment: "f" }, st };
}

async function runPlayer(base, path) {
  const deadline = Date.now() + TOTAL_TIMEOUT;
  const pageResp = await fetch(base + path, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(TOTAL_TIMEOUT) });
  if (!pageResp.ok) throw new Error("page " + pageResp.status);
  // entry domains may redirect to the site's current one; everything else is same-origin
  base = new URL(pageResp.url).origin;
  let { props, modId, chunks, runtime } = parsePage(await pageResp.text());
  const scripts = await Promise.all(chunks.map((c) => getScript(base + c)));

  const win = new Window({ url: base + path, width: 1280, height: 720 });
  const timers = new Set();
  let closed = false;
  let rateLimited = false;

  const ctx = {};
  for (const k of Object.getOwnPropertyNames(globalThis)) {
    try {
      ctx[k] = globalThis[k];
    } catch {}
  }
  const hostKeys = new Set(Object.getOwnPropertyNames(globalThis));
  for (const k of Object.getOwnPropertyNames(win)) {
    if (!hostKeys.has(k)) {
      try {
        ctx[k] = win[k];
      } catch {}
    }
  }
  Object.assign(ctx, sandboxCrypto(), {
    window: ctx,
    self: ctx,
    globalThis: ctx,
    top: ctx,
    parent: { postMessage() {} },
    document: win.document,
    location: win.location,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    screen: win.screen,
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    open: () => null,
    MediaSource: undefined,
    ManagedMediaSource: undefined,
    WebKitMediaSource: undefined,
    XMLHttpRequest: class {
      open() {}
      send() {
        setTimeout(() => this.onerror?.(new Error("blocked")), 0);
      }
      setRequestHeader() {}
      abort() {}
      addEventListener() {}
    },
    navigator: {
      userAgent: UA,
      platform: "Win32",
      vendor: "Google Inc.",
      language: "en-US",
      languages: ["en-US"],
      maxTouchPoints: 0,
      cookieEnabled: true,
      onLine: true,
      plugins: { length: 0, namedItem: () => null, item: () => null },
      sendBeacon: () => true,
    },
    console: {
      log() {},
      warn() {},
      error() {},
      info() {},
      debug() {},
      dir() {},
      trace() {},
      group() {},
      groupEnd() {},
      time() {},
      timeEnd() {},
      table: nativeLike("table"),
      clear: nativeLike("clear"),
    },
    setTimeout: (f, ms, ...a) => {
      const id = setTimeout(() => {
        timers.delete(id);
        if (!closed) f(...a);
      }, ms);
      timers.add(id);
      return id;
    },
    setInterval: (f, ms, ...a) => {
      const id = setInterval(() => !closed && f(...a), Math.max(ms || 0, 50));
      timers.add(id);
      return id;
    },
    clearTimeout: (id) => (timers.delete(id), clearTimeout(id)),
    clearInterval: (id) => (timers.delete(id), clearInterval(id)),
    fetch: (input, opts = {}) => {
      // never reject: site code often lacks .catch and we don't want unhandled rejections
      if (closed) return new Promise(() => {});
      let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("/")) url = base + url;
      // only let the player talk to its own origin; skip ads, subtitles, analytics, media
      if (new URL(url).origin !== base || /\/wyzie\b/.test(url)) return Promise.resolve(new Response("", { status: 404 }));
      const h = new Headers(opts.headers);
      h.set("User-Agent", UA);
      h.set("Referer", base + path);
      h.set("Origin", base);
      return fetch(url, { ...opts, headers: h, signal: AbortSignal.timeout(SERVER_TIMEOUT) })
        .then((r) => {
          if (r.status === 429) rateLimited = true;
          return r;
        })
        .catch(() => new Response("", { status: 504 }));
    },
    webpackChunk_N_E: [],
  });

  const teardown = () => {
    closed = true;
    for (const id of timers) {
      clearTimeout(id);
      clearInterval(id);
    }
    timers.clear();
    try {
      win.happyDOM?.abort?.();
    } catch {}
    try {
      win.close();
    } catch {}
  };

  try {
    const vmCtx = vm.createContext(ctx);
    const runAll = (list) => {
      for (const s of list) {
        try {
          s.runInContext(vmCtx, { timeout: 15000 });
        } catch {}
      }
    };
    runAll(scripts);
    const modules = {};
    const collect = () => {
      for (const entry of ctx.webpackChunk_N_E) Object.assign(modules, entry[1]);
    };
    collect();
    if (!modules[modId]) throw new Error("player module missing");

    if (props.artifact) {
      if (!runtime) throw new Error("no webpack runtime");
      const { artifact, ...rest } = props;
      const v = playerBuild(modules[modId].toString(), artifact);
      const name = await chunkNamer(base + runtime);
      const paths = v.chunks.map((id) => "/_next/" + name(id)).filter((p) => !/undefined/.test(p) && !chunks.includes(p));
      // css-only chunk ids have no js file; a missing one just means a missing module below
      const extra = await Promise.allSettled(paths.map((p) => getScript(base + p)));
      runAll(extra.filter((r) => r.status === "fulfilled").map((r) => r.value));
      collect();
      if (!modules[v.mod]) throw new Error("player variant module missing");
      modId = v.mod;
      props = rest;
    }

    let scheduled = false;
    let renders = 0;
    const { R, JSX, st } = makeFakeReact(win, () => {
      if (scheduled || closed) return;
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        if (!closed && renders < 200) render();
      }, 0);
    });
    const nav = {
      useRouter: () => ({ push() {}, replace() {}, prefetch() {}, back() {}, refresh() {} }),
      useSearchParams: () => new URLSearchParams(""),
      usePathname: () => path,
      useParams: () => ({}),
    };
    const cache = {};
    const req = (id) => {
      if (cache[id]) return cache[id].exports;
      const m = (cache[id] = { exports: {}, id });
      if (!modules[id]) return (m.exports = new Proxy(function () {}, { get: () => () => {} }));
      modules[id].call(m.exports, m, m.exports, req);
      const ex = m.exports;
      if (ex && ex.useState && ex.useEffect && ex.createElement) m.exports = R;
      else if (ex && ex.jsx && ex.jsxs) m.exports = JSX;
      else if (ex && ex.useRouter && ex.useSearchParams) m.exports = nav;
      return m.exports;
    };
    Object.assign(req, {
      d: (e, t) => {
        for (const k in t)
          if (Object.hasOwn(t, k) && !Object.hasOwn(e, k)) Object.defineProperty(e, k, { enumerable: true, get: t[k] });
      },
      o: (e, t) => Object.hasOwn(e, t),
      r: (e) => Object.defineProperty(e, "__esModule", { value: true }),
      n: (e) => {
        const t = e && e.__esModule ? () => e.default : () => e;
        req.d(t, { a: t });
        return t;
      },
      t(o, n) {
        return 1 & n ? this(o) : o;
      },
      g: ctx,
      p: "/_next/",
      e: () => Promise.resolve(),
      nmd: (m) => m,
      hmd: (m) => m,
    });

    const Comp = req(modId).default;
    if (typeof Comp !== "function") throw new Error("player component not found");
    const render = () => {
      renders++;
      st.i = 0;
      try {
        Comp(props);
      } catch {}
      const effs = st.effects;
      st.effects = [];
      for (const f of effs) f();
    };

    const wait = (ms, pred) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        const tick = () => {
          if (closed || pred() || Date.now() - t0 > ms) return resolve();
          setTimeout(tick, 50);
        };
        tick();
      });

    render();

    // server list = the state hook holding [{ name, data, ... }]
    const serversHook = () =>
      st.hooks.find((h) => h?.state && Array.isArray(h.v) && h.v.length && h.v.every((s) => s && s.name && s.data));
    await wait(deadline - Date.now(), () => rateLimited || serversHook());
    const sh = serversHook();
    if (!sh) throw new Error(rateLimited ? "rate limited (429)" : "no server list");

    // The decrypted source ends up in a hook as { url, tracks, noReferrer, mp4, ... }.
    // Attribute each new one to the server that is selected when it appears.
    const seen = new Set();
    const byServer = new Map();
    const harvest = () => {
      for (const h of st.hooks) {
        const v = h && (h.state ? h.v : h.current);
        if (!v || typeof v !== "object" || seen.has(v)) continue;
        if (typeof v.url !== "string" || !/^https?:/.test(v.url) || !("tracks" in v || "noReferrer" in v)) continue;
        seen.add(v);
        // (it may already be marked failed too: the sandbox cannot play anything)
        const srv = sh.v.find((s) => s.selected);
        if (srv && !byServer.has(srv.name)) byServer.set(srv.name, { name: srv.name, description: srv.description, obj: v });
      }
    };
    const poller = setInterval(harvest, 20);
    try {
      for (const { name } of [...sh.v]) {
        if (Date.now() > deadline || rateLimited) break;
        harvest();
        if (byServer.has(name)) continue;
        sh.set((list) => list.map((s) => ({ ...s, selected: s.name === name, failed: s.name !== name })));
        // a server without the title is marked failed by the player straight away
        await wait(Math.min(SERVER_TIMEOUT, deadline - Date.now()), () => {
          harvest();
          return byServer.has(name) || rateLimited || sh.v.some((s) => s.name === name && s.failed);
        });
        // the sandboxed player can't actually play, so it soon marks the selected server
        // failed; let that settle so it doesn't land on the next server we select.
        await wait(Math.min(1500, deadline - Date.now()), () => sh.v.every((s) => s.failed || !s.selected));
      }
      harvest();
    } finally {
      clearInterval(poller);
    }
    const found = sh.v.map((s) => byServer.get(s.name)).filter(Boolean);
    return { base, found };
  } finally {
    teardown();
  }
}

// After a 429 the site is skipped for a while: retrying only extends the ban, and the
// caller's fallback chain moves on to the next white-label domain immediately.
const RATE_LIMIT_COOLDOWN = 60 * 1000;
const coolingUntil = new Map(); // base -> timestamp

// Some servers hand back dead URLs; the caller's liveness check drops those.
export async function vidfastFamilyExtract({ base, id, name }, type, tmdbId, season, episode) {
  try {
    if (Date.now() < (coolingUntil.get(base) || 0)) return [];
    const isTV = type !== "movie";
    const path = isTV ? `/tv/${tmdbId}/${season}/${episode}` : `/movie/${tmdbId}`;
    const { base: origin, found } = await runPlayer(base, path).catch((e) => {
      if (/\b429\b/.test(e.message)) coolingUntil.set(base, Date.now() + RATE_LIMIT_COOLDOWN);
      throw e;
    });
    const seen = new Set();
    const streams = [];
    for (const { name: server, description, obj } of found) {
      if (seen.has(obj.url)) continue;
      seen.add(obj.url);
      const isFile = obj.mp4 === true || /\.mp4(\?|$)/i.test(obj.url);
      const s = {
        url: obj.url,
        type: isFile ? "file" : "hls",
        provider: id,
        providerName: `${name} ${server}`,
      };
      if (/4k/i.test(description || "")) s.quality = "2160p";
      if (!obj.noReferrer) s.headers = { Referer: origin + "/", Origin: origin };
      streams.push(s);
    }
    return streams;
  } catch (e) {
    console.log(`[${id}] error:`, e.message);
    return [];
  }
}

export async function vidfastExtract(type, tmdbId, season, episode) {
  return vidfastFamilyExtract({ base: "https://vidfast.pro", id: "vidfast", name: "VidFast" }, type, tmdbId, season, episode);
}
