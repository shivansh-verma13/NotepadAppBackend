import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { UserModel } from "../../models/user.js";
import { checkPassword, hashPassword } from "../../utils/password.js";
import { startAtNewLimitWindow, startWorld } from "./helpers.js";

const password = "a made-up password";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// A server behind its proxy, so that each request can come from its own made-up address.
async function world(t) {
  startAtNewLimitWindow(t);
  const proxySecret = randomBytes(32).toString("hex");
  const { start } = await startWorld(t, 2, { proxySecret, turnstileSecret: "made-up-secret" });
  const service = { calls: 0, down: false };
  const used = new Set();
  const turnstileFetch = async (_url, { body }) => {
    service.calls++;
    if (service.down) throw new Error("made-up outage");
    const { response } = JSON.parse(body);
    const good = response.startsWith("good-") && !used.has(response);
    used.add(response);
    return Response.json(good ? { success: true, action: response.startsWith("good-up-") ? "sign-up" : "sign-in", hostname: "localhost" } : { success: false, "error-codes": ["invalid-input-response"] });
  };
  const { port, headers } = await start({ turnstileFetch });
  async function post(address, route, body) {
    const time = String(Date.now());
    const path = `/notepad/user/${route}`;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { ...headers(), "X-Notes-Client-IP": address, "X-Notes-Proxy-Time": time,
        "X-Notes-Proxy-Signature": createHmac("sha256", proxySecret).update(JSON.stringify([time, address, "POST", path])).digest("hex") },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  const signIn = (address, username, secret = password, turnstileToken) =>
    post(address, "login", { username, password: secret, ...(turnstileToken && { turnstileToken }) });
  const stored = await hashPassword({ socket: {} }, password);
  await UserModel.collection.insertMany(["real", "other"].map(username => ({ name: "Made up", username, password: stored, notes: [] })));
  let serial = 0;
  return { post, signIn, service, token: (kind = "in") => `good-${kind}-${serial++}`, limits: () => UserModel.db.db.collection("rate_limits") };
}

test("under a flood from many addresses, people who pass the check still get in", { timeout: 180000 }, async t => {
  const { signIn, service, token, limits } = await world(t);
  // A quiet server asks nobody for anything.
  assert.equal((await signIn("192.0.2.1", "real")).status, 200);
  assert.equal(service.calls, 0);
  // This address fails often enough to need the check however quiet the server is.
  for (let i = 0; i < 10; i++) assert.equal((await signIn("192.0.2.60", `early-${i}`, "wrong password")).status, 401);

  let flooding = true;
  const replies = {};
  const flood = Array.from({ length: 40 }, async (_, worker) => {
    for (let i = 0; flooding; i++) {
      const { status, body } = await signIn(`10.${worker}.${i >> 8}.${i & 255}`, `guess-${worker}-${i}`, "wrong password");
      const key = status === 401 ? "compared" : body.status;
      replies[key] = (replies[key] ?? 0) + 1;
    }
  });
  // The flood stops even when an assertion fails, so nothing runs on after the test.
  try {
    await pause(500);
    for (let i = 0; i < 8; i++) {
      const address = `192.0.2.${10 + i}`;
      const first = await signIn(address, "real");
      // Usually asked for the check; now and then there is an unchecked place free.
      if (first.status !== 200) assert.deepEqual([first.status, first.body.status], [403, "turnstile-required"]);
      const started = Date.now();
      assert.equal((await signIn(address, "real", password, token())).status, 200);
      assert.ok(Date.now() - started < 5000);
    }
    // A made-up token gets nowhere.
    assert.equal((await signIn("192.0.2.60", "real", password, "junk")).body.status, "turnstile-failed");
  } finally {
    flooding = false;
    await Promise.all(flood);
  }
  assert.ok(replies.compared > 0 && replies["turnstile-required"] > replies.compared, JSON.stringify(replies));
  assert.deepEqual(Object.keys(replies).sort(), ["compared", "turnstile-required"]);

  // Being asked for the check uses up none of an address's attempts, and the flood leaves nothing behind.
  const counted = await limits().countDocuments({ _id: /^sign-in:/ });
  assert.ok(counted < replies.compared + 40, `${counted} rows for ${replies.compared} compared`);
  assert.equal((await signIn("192.0.2.70", "real")).status, 200);
});

test("many failures from one address need the check there and nowhere else, whether or not the name exists", { timeout: 180000 }, async t => {
  const { signIn, token } = await world(t);
  const last = [];
  for (let i = 0; i < 10; i++) last.push((await signIn("192.0.2.1", `guess-${i}`, "wrong password")).body.turnstile);
  assert.deepEqual(last, [...Array(9).fill(undefined), "required"]);
  const known = await signIn("192.0.2.1", "real");
  assert.deepEqual([known.status, known.body.status], [403, "turnstile-required"]);
  assert.deepEqual(await signIn("192.0.2.1", "nobody"), known);
  assert.equal((await signIn("192.0.2.1", "real", password, token())).status, 200);
  assert.equal((await signIn("192.0.2.2", "real")).status, 200);
});

test("an outage of the check locks nobody out, and guesses at one name still have an end", { timeout: 180000 }, async t => {
  const { signIn, service, token } = await world(t);
  service.down = true;
  // Until it is sure, those who need the check are refused, and nobody gets extra guesses.
  for (let i = 0; i < 5; i++) assert.equal((await signIn(`203.0.113.${i + 1}`, "early", "wrong password")).status, 401);
  assert.equal((await signIn("203.0.113.6", "early", password, token())).status, 503);
  // It finds out by itself.
  while (service.calls < 3) await pause(100);
  await pause(100);
  const statuses = [];
  // Each from its own address, so only the username's own limit applies.
  for (let i = 0; i < 12; i++) statuses.push((await signIn(`192.0.2.${i + 1}`, "real", "wrong password", i < 5 ? undefined : token())).status);
  assert.deepEqual(statuses, [...Array(10).fill(401), 503, 503]);
  // Other people sign in as usual, more of them at once than would otherwise go unchecked.
  const together = await Promise.all(Array.from({ length: 6 }, (_, i) => signIn(`198.51.100.${i + 1}`, "other")));
  assert.deepEqual(together.map(reply => reply.status), Array(6).fill(200));
});

test("a request that is refused after waiting in the queue uses up none of its limits", { timeout: 180000 }, async t => {
  const { post, signIn, token, limits } = await world(t);
  const { _id } = await UserModel.collection.findOne({ username: "other" });
  const code = `${_id}.${"b".repeat(43)}`;
  await UserModel.collection.updateOne({ _id }, { $set: { recoveryDigest: createHash("sha256").update(code).digest("hex") } });
  const send = {
    "sign-up": () => post("192.0.2.1", "register", { name: "n", username: "newcomer", password, turnstileToken: token("up") }),
    "password-reset": () => post("192.0.2.2", "password-reset", { code, newPassword: password }),
    "sign-in": () => signIn("192.0.2.3", "real"),
  };
  const count = async name => (await limits().find({ _id: new RegExp(`^${name}:`) }).toArray()).reduce((sum, row) => sum + row.count, 0);

  // One comparison at a very high cost lasts longer than anybody may wait for a turn.
  const holding = checkPassword({ notesClientIP: "10.0.0.1" }, "wrong", `$2b$19$${"a".repeat(53)}`);
  const waiting = Promise.all(Object.values(send).map(request => request()));
  // Sign-up and sign-in share the sign-in limit, so it holds two.
  while (await count("sign-in") < 2 || await count("sign-up") < 1 || await count("password-reset") < 1) await pause(50);
  const replies = await waiting;
  assert.deepEqual(replies.map(reply => reply.status), [429, 429, 403]);
  assert.deepEqual(replies.map(reply => reply.body.status), ["busy", "busy", "turnstile-required"]);
  for (const name of [...Object.keys(send), "login-fail"]) assert.equal(await count(name), 0, name);

  // The same requests go through once there is room, and are counted then.
  await holding;
  const later = [];
  for (const request of Object.values(send)) later.push((await request()).status);
  assert.deepEqual(later, [201, 200, 200]);
  assert.deepEqual([await count("sign-up"), await count("password-reset"), await count("sign-in")], [1, 1, 2]);
});
