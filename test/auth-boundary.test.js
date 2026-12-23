import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { deflateSync } from "node:zlib";
import { readConfig } from "../utils/config.js";
import { createApp } from "../app.js";

const env = () => ({ JWT_SECRET: randomBytes(32).toString("hex"), COOKIE_SECRET: randomBytes(32).toString("hex"), MONGODB_URL: "mongodb://127.0.0.1:27017/synthetic" });

test("compressed JSON followed by late trailing bytes does not terminate the API", { timeout: 10000 }, async t => {
  const server = createApp(readConfig(env())).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Finish the compressed frame before finishing the HTTP body. This exercises
  // the decoder lifecycle behind GHSA-27r3-jxmh-p828 without touching persistence.
  const frame = Buffer.concat([deflateSync("{}"), Buffer.from([0])]);
  const trailing = Buffer.alloc(1024);
  await new Promise((resolve, reject) => {
    const outgoing = request(`${base}/notepad/user/logout`, { method: "POST", agent: false, headers: {
      Origin: "http://localhost:3000", "X-Notes-Request": "1",
      "Content-Type": "application/json", "Content-Encoding": "deflate",
      "Content-Length": frame.length + trailing.length,
    } }, response => {
      response.resume();
      response.once("error", reject);
      response.once("end", () => {
        outgoing.end(trailing);
        if (response.statusCode !== 200) reject(new Error("Compressed logout failed"));
      });
    });
    outgoing.setTimeout(3000, () => outgoing.destroy(new Error("Compressed request timed out")));
    outgoing.once("error", reject);
    outgoing.once("close", resolve);
    outgoing.write(frame);
  });
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 503, "API still answers without a database");
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.deepEqual(await health.json(), { status: "unavailable" });
  assert.equal((await fetch(`${base}/notepad/user/logout`)).status, 405);
});

test("health exposes only a valid lowercase Render commit SHA", async t => {
  const previous = process.env.RENDER_GIT_COMMIT;
  t.after(() => {
    if (previous === undefined) delete process.env.RENDER_GIT_COMMIT;
    else process.env.RENDER_GIT_COMMIT = previous;
  });
  const server = createApp(readConfig(env())).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.RENDER_GIT_COMMIT = "a".repeat(40);
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: "unavailable", commit: "a".repeat(40) });
  for (const invalid of ["A".repeat(40), "a".repeat(39), "a".repeat(41)]) {
    process.env.RENDER_GIT_COMMIT = invalid;
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: "unavailable" });
  }
});

test("configuration fails closed and production cookies are host-only HTTPS", () => {
  assert.throws(() => readConfig({}), /JWT_SECRET/);
  assert.throws(() => readConfig({ ...env(), NODE_ENV: "production" }));
  for (const origin of ["*", "https://example.test/", "https://user:password@example.test", "http://example.test"]) {
    assert.throws(() => readConfig({ ...env(), NODE_ENV: "production", FRONTEND_ORIGINS: origin }));
  }
  assert.throws(() => readConfig({ ...env(), COOKIE_SAME_SITE: "none" }));
  assert.throws(() => readConfig({ ...env(), PORT: "0" }));
  const settings = readConfig({ ...env(), NODE_ENV: "production", NOTES_PROXY_SECRET: randomBytes(32).toString("hex"), FRONTEND_ORIGINS: "https://notes.example.test", COOKIE_SAME_SITE: "none" });
  assert.equal(settings.cookieOptions.secure, true);
  assert.equal(settings.cookieOptions.sameSite, "none");
  assert.equal(settings.cookieOptions.domain, undefined);
  assert.equal(settings.registrationPaused, true);
  assert.equal(readConfig(env()).registrationPaused, false);
  assert.throws(() => readConfig({ ...env(), NOTES_REGISTRATION_PAUSED: "typo" }), /NOTES_REGISTRATION_PAUSED/);
});

test("new accounts stay in the old notes place until switched, and production sign-up needs the browser check", () => {
  assert.equal(readConfig(env()).newAccountStore, 1);
  assert.equal(readConfig({ ...env(), NOTES_NEW_ACCOUNT_STORE: "embedded" }).newAccountStore, 1);
  assert.equal(readConfig({ ...env(), NOTES_NEW_ACCOUNT_STORE: "collection" }).newAccountStore, 2);
  assert.throws(() => readConfig({ ...env(), NOTES_NEW_ACCOUNT_STORE: "colection" }), /NOTES_NEW_ACCOUNT_STORE/);
  assert.equal(readConfig(env()).signUpsPerDay, 5);
  const hosted = { ...env(), NODE_ENV: "production", NOTES_PROXY_SECRET: randomBytes(32).toString("hex"),
    FRONTEND_ORIGINS: "https://notes.example.test", NOTES_REGISTRATION_PAUSED: "false" };
  assert.equal(readConfig(hosted).registrationPaused, true);
  assert.equal(readConfig({ ...hosted, NOTES_TURNSTILE_SECRET: "  " }).registrationPaused, true);
  assert.equal(readConfig({ ...hosted, NOTES_TURNSTILE_SECRET: "made-up-secret" }).registrationPaused, false);
});

test("pausing registration blocks requests before parsing while logout remains available", async t => {
  const server = createApp(readConfig({ ...env(), NOTES_REGISTRATION_PAUSED: "true" })).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = route => fetch(`${base}/notepad/user/${route}`, {
    method: "POST",
    headers: { Origin: "http://localhost:3000", "X-Notes-Request": "1", "Content-Type": "application/json" },
    body: route === "register" ? "{" : "{}",
  });
  assert.equal((await post("register")).status, 503);
  assert.equal((await post("logout")).status, 200);
});

test("a doubled slash cannot slip past the sign-up pause or the sign-in limit", async t => {
  const start = async settings => {
    const server = createApp(settings).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    return route => fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: "POST", headers: { Origin: "http://localhost:3000", "X-Notes-Request": "1", "Content-Type": "application/json" }, body: "{}",
    });
  };
  const post = await start({ ...readConfig({ ...env(), NOTES_REGISTRATION_PAUSED: "true" }), authLimit: { limit: 1 } });
  assert.equal((await post("/notepad/user/register")).status, 503);
  assert.equal((await post("/notepad/user/login")).status, 422);
  for (const route of ["/notepad//user/register", "/notepad/user//register", "/notepad/user/register//", "/notepad//user/login", "/notepad/user//login", "//notepad/user/login"]) {
    assert.equal((await post(route)).status, 404, route);
  }
  // Spellings Express does treat as the same route keep the same limits.
  for (const route of ["/notepad/user/login", "/notepad/user/login/", "/Notepad/USER/Login"]) assert.equal((await post(route)).status, 429, route);
  assert.equal((await post("/notepad/user/Register/")).status, 503);
});

test("one address has a ceiling over every route", async t => {
  const server = createApp({ ...readConfig(env()), requestsPerMinute: 3 }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const statuses = [];
  for (const route of ["user/auth", "notes/all-notes", "ai/settings", "user/auth"]) {
    statuses.push((await fetch(`http://127.0.0.1:${server.address().port}/notepad/${route}`)).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 429]);
});

test("HTTP boundary rejects hostile/missing origins, simple writes and invalid bodies", async t => {
  const server = createApp(readConfig(env())).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const write = (headers, body = "{}") => fetch(`${base}/notepad/user/logout`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
  for (const headers of [{}, { Origin: "http://localhost:3000" }, { Origin: "http://localhost:3000.evil.test", "X-Notes-Request": "1" }, { Origin: "null", "X-Notes-Request": "1" }]) {
    assert.equal((await write(headers)).status, 403);
  }
  const headers = { Origin: "http://localhost:3000", "X-Notes-Request": "1" };
  const logout = await write(headers);
  assert.equal(logout.status, 200);
  const cookie = logout.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/); assert.doesNotMatch(cookie, /Domain=|Secure/);
  assert.equal((await fetch(`${base}/notepad/user/logout`)).status, 405);
  assert.equal((await write(headers, "{")).status, 400);
  assert.equal((await write(headers, JSON.stringify({ x: "x".repeat(140000) }))).status, 413);
  assert.equal((await fetch(`${base}/health`)).status, 503);
  const preflight = await fetch(`${base}/notepad/user/login`, { method: "OPTIONS", headers: { Origin: "http://localhost:3000", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-notes-request" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:3000");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
  const invalid = await fetch(`${base}/notepad/user/login`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ username: { $ne: null }, password: "secret-value" }) });
  assert.equal(invalid.status, 422);
  assert.doesNotMatch(await invalid.text(), /secret-value/);
});
