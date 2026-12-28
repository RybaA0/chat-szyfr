// Wspólny hook dla testów klienta: ładuje PRAWDZIWE pliki src/lib/*.ts w Node
// (dokleja ".ts" do importów bez rozszerzenia i rozwija alias "@/").
import { register } from "node:module";
const src = new URL("../src/", import.meta.url).href;
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) specifier = ${JSON.stringify(src)} + specifier.slice(2);
  if (/^(\\.|file:)/.test(specifier) && !/\\.[cm]?[jt]sx?$/i.test(specifier)) specifier += ".ts";
  return next(specifier, context);
}`), import.meta.url);

// Minimalna atrapa IndexedDB (tylko to, czego używają chatlock.ts i msgcache.ts), z kopiowaniem wartości.
const dbs = new Map();
class Range { constructor(lo, hi) { this.lo = lo; this.hi = hi; } has(k) { return k >= this.lo && k <= this.hi; } }
function store(map, later) {
  const req = (fn) => { const r = {}; later(() => { r.result = fn(); r.onsuccess?.(); }); return r; };
  const keys = (q) => [...map.keys()].sort().filter((k) => !q || q.has(k));
  return {
    get: (k) => req(() => structuredClone(map.get(k))),
    getKey: (k) => req(() => (map.has(k) ? k : undefined)),
    getAllKeys: () => req(() => keys()),
    put: (v, k) => { const c = structuredClone(v); return req(() => { map.set(k, c); return k; }); },
    delete: (q) => req(() => { if (q instanceof Range) for (const k of keys(q)) map.delete(k); else map.delete(q); }),
    openCursor(q) {
      const r = {}; let list = null, i = 0;
      const step = () => later(() => {
        list ??= keys(q);
        while (i < list.length && !map.has(list[i])) i++;
        const key = list[i++];
        r.result = key === undefined ? null : { key, value: structuredClone(map.get(key)), delete: () => map.delete(key), continue: step };
        r.onsuccess?.();
      });
      step();
      return r;
    },
  };
}
export function installIndexedDB() {
  globalThis.IDBKeyRange = { bound: (a, b) => new Range(a, b) };
  globalThis.indexedDB = {
    open(name) {
      const req = {};
      setTimeout(() => {
        const fresh = !dbs.has(name);
        if (fresh) dbs.set(name, new Map());
        const stores = dbs.get(name);
        req.result = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore: (n) => { stores.set(n, new Map()); },
          close() {},
          transaction() {
            const tx = {}; const q = [];
            const later = (f) => q.push(f);
            const pump = () => { const f = q.shift(); if (f) { f(); setTimeout(pump); } else tx.oncomplete?.(); };
            setTimeout(pump);
            tx.objectStore = (n) => store(stores.get(n), later);
            return tx;
          },
        };
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  return dbs;
}
export function installLocalStorage() {
  const m = new Map();
  globalThis.localStorage = {
    getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
    key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; },
  };
}
