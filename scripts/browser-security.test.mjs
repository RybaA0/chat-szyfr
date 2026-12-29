import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { authenticate } from "../ws-server/sessions.mjs";
import vm from "node:vm";

// Run after npm run build. No accounts or database credentials needed.
test("production HTML gets a fresh nonce and cannot be shared", async (t) => {
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "0"]);
  t.after(() => child.kill());
  child.stderr.pipe(process.stderr);
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Startup timeout")), 30000);
    child.once("exit", () => { clearTimeout(timer); reject(Error("Server stopped")); });
    child.stdout.on("data", chunk => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
  });
  async function check() {
    const r = await fetch(url + "/login", { headers: { "x-nonce": "client" } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control"), /no-store/);
    const script = r.headers.get("content-security-policy").split(";").find(d => d.trim().startsWith("script-src"));
    assert.doesNotMatch(script, /unsafe-|client/);
    const nonce = script.match(/'nonce-([^']+)'/)[1];
    const tags = (await r.text()).match(/<script\b[^>]*>/g);
    assert.ok(tags.length > 1);
    for (const tag of tags) assert.ok(tag.includes('nonce="' + nonce + '"'), tag);
    return nonce;
  }
  assert.notEqual(await check(), await check());
});

test("generated worker precaches only public files and uses network navigation", () => {
  const sw = readFileSync("public/sw.js", "utf8");
  assert.match(sw, /NetworkOnly/);
  assert.match(sw, /fallbackURL:"\/offline.html"/);
  assert.match(sw, /importScripts\("\/cache-cleanup.js"\)/);
  assert.doesNotMatch(sw, /start-url|static-assets|StaleWhileRevalidate/);
  for (const [,url] of sw.matchAll(/url:"([^"]+)"/g))
    assert.match(url, /^\/(?:_next\/static\/.*|icon-(192|512).png|cache-cleanup\.js|offline\.html)$/);
});

test("activation removes old page caches without clearing other storage", async () => {
  const deleted = [];
  let done;
  vm.runInNewContext(readFileSync("public/cache-cleanup.js", "utf8"), {
    self: { addEventListener(type, cb) { assert.equal(type, "activate"); cb({ waitUntil(p) { done = p; } }); } },
    caches: { delete(name) { deleted.push(name); } }
  });
  await done;
  assert.deepEqual(deleted.sort(), ["pages","start-url","static-assets"]);
});

test("logout replaces the document only after server confirmation", async () => {
  const events = [];
  let ok = false;
  const source = readFileSync("src/lib/logout.ts", "utf8").replace("export ", "");
  const logout = vm.runInNewContext(source + "\nlogoutAndRedirect", {
    fetch: async (url, opts) => {
      events.push([url, opts.method]);
      return { ok };
    },
    window: { alert: () => events.push("alert"), location: { replace: url => events.push(url) } }
  });
  await logout();
  ok = true;
  await logout();
  assert.deepEqual(events, [["/api/auth/logout","POST"], "alert", ["/api/auth/logout","POST"], "/login"]);
});

test("WebSocket login checks live session state even with a valid ticket", async () => {
  const rows = new Map([["one","user"],["two","user"]]);
  const db = { async query(sql, [[id]]) {
    assert.match(sql, /revoked_at IS NULL/);
    assert.match(sql, /expires_at > NOW\(\)/);
    return [rows.has(id) ? [{ id, user_id: rows.get(id) }] : []];
  }};
  const login = sidHash => authenticate({
    db, origin: "https://example.test",
    redis: { getdel: async () => JSON.stringify({ uid: "user", sidHash }) },
    req: { url: "/ws?ticket=test", headers: {} }
  });
  assert.equal((await login("one")).userId, "user");
  rows.delete("one");
  assert.equal(await login("one"), null);
  assert.equal((await login("two")).userId, "user");
});
