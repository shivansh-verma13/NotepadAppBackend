import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { get } from "node:http";
import { hash } from "bcrypt";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { createRateLimit } from "../../utils/rate-limit.js";
import { UserModel } from "../../models/user.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";
import { PLACES, startAtNewLimitWindow, startDatabase } from "./helpers.js";

const origin = "http://localhost:3000";

for (const [where, place] of PLACES) test(`real local MongoDB: session revocation, password rules and limits shared between servers (${where})`, { timeout: 180000 }, async t => {
  const mongoUri = await startDatabase(t);
  startAtNewLimitWindow(t);
  const secret = () => randomBytes(32).toString("hex");
  process.env.JWT_SECRET = secret();
  const settings = readConfig({ NODE_ENV: "test", MONGODB_URL: mongoUri, JWT_SECRET: process.env.JWT_SECRET, COOKIE_SECRET: secret(), FRONTEND_ORIGINS: origin });
  await connectToDatabase(settings.mongoUrl);
  t.after(() => disconnectFromDatabase());

  async function start(extra = {}) {
    const server = createApp({ ...settings, ...extra }, { newAccountStore: place }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    t.after(close);
    const base = `http://127.0.0.1:${server.address().port}/notepad`;
    const call = (path, { method = "POST", body, cookie } = {}) => fetch(base + path, {
      method, headers: { Origin: origin, "X-Notes-Request": "1", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { call, close, base };
  }
  const cookieOf = response => response.headers.get("set-cookie").split(";")[0];
  const auth = async (server, cookie) => (await server.call("/user/auth", { method: "GET", cookie })).status;

  const first = await start({ authLimit: { limit: 1000 } });
  const oldPassword = "sixsix";
  await UserModel.create({ name: "Short", username: "short-owner", password: await hash(oldPassword, 10) });
  const signIn = async (username, password) => first.call("/user/login", { body: { username, password } });

  // Existing six-character passwords still sign in; new ones need twelve.
  const a = cookieOf(await signIn("short-owner", oldPassword));
  const copy = cookieOf(await signIn("short-owner", oldPassword));
  assert.notEqual(a, copy);
  assert.equal((await first.call("/user/register", { body: { name: "New", username: "new-owner", password: "elevenchars" } })).status, 422);
  assert.equal((await first.call("/user/register", { body: { name: "New", username: "new-owner", password: "twelve chars" } })).status, 201);
  const unknown = await signIn("nobody-here", oldPassword);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await unknown.json(), { message: "Incorrect password or username" });

  // A copied cookie stops working after log out; other sign-ins stay.
  assert.equal(await auth(first, a), 200);
  assert.equal((await first.call("/user/logout", { body: {}, cookie: a })).status, 200);
  assert.equal(await auth(first, a), 401);
  assert.equal((await first.call("/notes/all-notes", { method: "GET", cookie: a })).status, 401);
  assert.equal((await first.call("/user/logout", { body: {}, cookie: a })).status, 200);
  assert.equal(await auth(first, copy), 200);
  // The expiry index is made once per process, so only the first database gets it.
  if (place === PLACES[0][1]) {
    const ttl = (await UserModel.db.db.collection("revoked_sessions").indexes()).find(index => index.name === "revoked_sessions_ttl");
    assert.equal(ttl.expireAfterSeconds, 0);
  }

  // Log out everywhere ends every session, but only for that account.
  const b = cookieOf(await signIn("new-owner", "twelve chars"));
  const c = cookieOf(await signIn("short-owner", oldPassword));
  assert.equal((await first.call("/user/logout-all", { body: {} })).status, 401);
  assert.equal((await first.call("/user/logout-all", { body: {}, cookie: c })).status, 200);
  assert.equal(await auth(first, c), 401);
  assert.equal(await auth(first, copy), 401);
  assert.equal(await auth(first, b), 200);

  // Changing the password ends other sessions and reissues this one.
  const d = cookieOf(await signIn("short-owner", oldPassword));
  const e = cookieOf(await signIn("short-owner", oldPassword));
  const change = body => first.call("/user/change-password", { body, cookie: d });
  assert.equal((await change({ password: oldPassword, newPassword: "elevenchars" })).status, 400);
  assert.equal((await change({ password: "wrongwrong", newPassword: "a much longer one" })).status, 403);
  assert.equal((await change({ password: oldPassword, newPassword: "a much longer one", ownerId: "x" })).status, 400);
  const changed = await change({ password: oldPassword, newPassword: "a much longer one" });
  assert.equal(changed.status, 200);
  assert.equal(await auth(first, d), 401);
  assert.equal(await auth(first, e), 401);
  assert.equal(await auth(first, cookieOf(changed)), 200);
  assert.equal(await auth(first, b), 200);
  assert.equal((await signIn("short-owner", oldPassword)).status, 401);
  assert.equal((await signIn("short-owner", "a much longer one")).status, 200);

  // Replies of any size worth compressing are gzipped.
  assert.equal((await first.call("/notes/newNote", { body: { title: "Long", content: "words ".repeat(500) }, cookie: b })).status, 201);
  const compressed = await new Promise((resolve, reject) => {
    get(first.base + "/notes/all-notes", { headers: { Origin: origin, Cookie: b, "Accept-Encoding": "gzip" } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ encoding: res.headers["content-encoding"], body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
  assert.equal(compressed.encoding, "gzip");
  assert.equal(JSON.parse(gunzipSync(compressed.body)).userNotes[0].title, "Long");

  // Sign-in limit holds across two servers and a restart.
  await UserModel.db.db.collection("rate_limits").deleteMany({});
  const one = await start({ authLimit: { limit: 3 } });
  const two = await start({ authLimit: { limit: 3 } });
  const attempt = server => server.call("/user/login", { body: {} });
  assert.equal((await attempt(one)).status, 422);
  assert.equal((await attempt(two)).status, 422);
  assert.equal((await attempt(one)).status, 422);
  const blocked = await attempt(two);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  await one.close();
  assert.equal((await attempt(await start({ authLimit: { limit: 3 } }))).status, 429);
  const stored = await UserModel.db.db.collection("rate_limits").find().toArray();
  assert.ok(stored.every(row => row.expiresAt instanceof Date && !row._id.includes("127.0.0.1")));

  // Note limits are per account, shared between servers, and count saves and deletes together.
  const load = (server, cookie) => server.call("/notes/all-notes", { method: "GET", cookie });
  await UserModel.db.db.collection("rate_limits").deleteMany({});
  const left = await start();
  const right = await start();
  const f = cookieOf(await signIn("short-owner", "a much longer one"));
  for (let i = 0; i < 30; i++) assert.equal((await load(i % 2 ? left : right, b)).status, 200);
  const limited = await load(left, b);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(typeof (await limited.json()).resetsAt, "string");
  assert.equal((await load(await start(), b)).status, 429);
  assert.equal((await load(left, f)).status, 200);
  for (let i = 0; i < 60; i++) {
    assert.equal((await (i % 2 ? left : right).call("/notes/updateNote", { method: "PATCH", body: {}, cookie: b })).status, 400);
  }
  assert.equal((await left.call("/notes/deleteNote/invalid", { method: "DELETE", cookie: b })).status, 429);
  assert.equal((await right.call("/notes/newNote", { body: {}, cookie: b })).status, 429);
  assert.equal((await right.call("/notes/newNote", { body: {}, cookie: f })).status, 400);

  // The longer window still applies after the shorter one has reset.
  let time = Date.UTC(2030, 0, 1);
  const options = { name: "synthetic", secret: secret(), keyOf: () => "owner", message: "Slow down", now: () => time,
    windows: [{ limit: 2, windowMs: 1000 }, { limit: 3, windowMs: 100000 }] };
  const run = async limiter => {
    let status = 200;
    const res = { set() { return this; }, status(code) { status = code; return this; }, json() { return this; } };
    await limiter({}, res, () => {});
    return status;
  };
  assert.equal(await run(createRateLimit(options)), 200);
  assert.equal(await run(createRateLimit(options)), 200);
  assert.equal(await run(createRateLimit(options)), 429);
  time += 1000;
  assert.equal(await run(createRateLimit(options)), 200);
  assert.equal(await run(createRateLimit(options)), 429);
});
