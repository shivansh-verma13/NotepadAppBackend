import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { addressKey } from "../utils/client-address.js";
import { createRateLimit, createRateLimitStore } from "../utils/rate-limit.js";
import { createAuthLimiter } from "../utils/auth-limiter.js";

async function status(limiter, address) {
  let result = 200;
  const res = { set() { return this; }, status(code) { result = code; return this; }, json() { return this; } };
  await new Promise(resolve => {
    const done = res.json;
    res.json = function () { resolve(); return done.call(this); };
    limiter({ socket: { remoteAddress: address } }, res, resolve);
  });
  return result;
}

// Just enough of a MongoDB collection for one counter per ID.
function memoryDatabase({ indexFails = false } = {}) {
  const rows = new Map();
  const state = { indexAttempts: 0, rows };
  const collection = {
    async createIndex() {
      state.indexAttempts++;
      if (indexFails) throw new Error("not allowed");
    },
    async updateOne({ _id, count }) {
      const current = rows.get(_id) ?? 0;
      if (current >= count.$lt) throw Object.assign(new Error("duplicate"), { code: 11000 });
      rows.set(_id, current + 1);
      return { matchedCount: 1 };
    },
  };
  const db = { collection: () => collection };
  return { state, database: () => db };
}

test("IPv6 is counted per /64 and IPv4-mapped addresses as IPv4", () => {
  for (const address of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2:a::", "2001:db8:1:2::1%eth0"]) {
    assert.equal(addressKey(address), "2001:db8:1:2::/64", address);
  }
  assert.notEqual(addressKey("2001:db8:1:3::1"), addressKey("2001:db8:1:2::1"));
  for (const address of ["::ffff:192.0.2.7", "::FFFF:c000:207", "0:0:0:0:0:ffff:192.0.2.7", "192.0.2.7"]) {
    assert.equal(addressKey(address), "192.0.2.7", address);
  }
  assert.equal(addressKey(undefined), "unknown");
  const limiter = createAuthLimiter({ limit: 1 });
  let allowed = 0;
  const res = { set() { return this; }, status() { return this; }, json() { return this; } };
  for (const remoteAddress of ["2001:db8::1", "2001:db8::2"]) limiter({ socket: { remoteAddress } }, res, () => allowed++);
  assert.equal(allowed, 1);
});

test("a full in-process map defers to the shared store and refuses only without it", async () => {
  const secret = randomBytes(32).toString("hex");
  const { database } = memoryDatabase();
  // A fixed time, so that no window can end between these calls.
  const options = { name: "full", secret, message: "Slow down", windows: [{ limit: 2 }], maxKeys: 1, now: () => Date.UTC(2030, 0, 1) };
  const shared = createRateLimit({ ...options, store: createRateLimitStore(database) });
  assert.equal(await status(shared, "192.0.2.1"), 200);
  assert.equal(await status(shared, "192.0.2.2"), 200);
  assert.equal(await status(shared, "192.0.2.2"), 200);
  assert.equal(await status(shared, "192.0.2.2"), 429);
  for (const store of [async () => null, async () => { throw new Error("database unavailable"); }]) {
    const alone = createRateLimit({ ...options, store });
    assert.equal(await status(alone, "192.0.2.1"), 200);
    assert.equal(await status(alone, "192.0.2.2"), 429);
  }
});

test("a failed expiry index leaves shared limits on, warns once and retries later", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let time = 0;
  const { state, database } = memoryDatabase({ indexFails: true });
  const store = createRateLimitStore(database, () => time);
  const make = () => createRateLimit({ name: "ttl", secret: randomBytes(32).toString("hex"), message: "Slow down",
    windows: [{ limit: 100 }], keyOf: () => "owner", store });
  const limiter = make();
  for (let i = 0; i < 3; i++) assert.equal(await status(limiter, "192.0.2.1"), 200);
  assert.deepEqual([state.indexAttempts, [...state.rows.values()]], [1, [3]]);
  time += 10 * 60 * 1000;
  assert.equal(await status(limiter, "192.0.2.1"), 200);
  assert.equal(state.indexAttempts, 2);
  assert.equal(warn.mock.callCount(), 1);
});
