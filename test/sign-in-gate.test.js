import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRateLimit, uncount } from "../utils/rate-limit.js";
import { signInGate, UNCHECKED_AT_ONCE } from "../utils/sign-in-gate.js";
import { createTurnstile } from "../utils/turnstile.js";

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("a place without the check comes back once, when the reply or only its connection closes", () => {
  const turnstile = { available: () => true, addressNeedsCheck: () => false, probe() {} };
  const visit = socket => {
    const res = Object.assign(new EventEmitter(), {
      locals: {}, status(code) { this.code = code; return this; }, json() { return this; },
    });
    let passed = false;
    signInGate({ notesClientIP: "192.0.2.1", socket, body: {}, app: { locals: { turnstile } } }, res, () => { passed = true; });
    return { res, passed };
  };
  const socket = new EventEmitter();
  for (let round = 0; round < 3; round++) {
    const visits = Array.from({ length: UNCHECKED_AT_ONCE }, () => visit(socket));
    assert.ok(visits.every(({ passed }) => passed));
    const refused = visit(socket);
    assert.deepEqual([refused.passed, refused.res.code], [false, 403]);
    // The first reply closes and then its connection does; the others never close by themselves.
    visits[0].res.emit("close");
    socket.emit("close");
    assert.equal(socket.listenerCount("close"), 0);
  }
  // Somebody who has already gone takes no place.
  for (let i = 0; i < 5; i++) assert.equal(visit(Object.assign(new EventEmitter(), { destroyed: true })).passed, false);
  const last = visit(socket);
  assert.equal(last.passed, true);
  last.res.emit("close");
});

test("while the places are taken, a token goes through the gate only to be checked", async () => {
  let asked = 0;
  const turnstile = createTurnstile({ secret: "s", limitSecret: "l", origins: ["https://notes.example"],
    fetchRequest: async () => { asked++; return Response.json({ success: false, "error-codes": ["invalid-input-response"] }); },
    store: async () => ({ async updateOne() { return { matchedCount: 1 }; }, async findOne() { return { count: 1 }; } }) });
  const visit = body => {
    const req = { notesClientIP: "192.0.2.1", socket: new EventEmitter(), body, app: { locals: { turnstile } } };
    const res = Object.assign(new EventEmitter(), { locals: {}, status() { return this; }, json() { return this; } });
    let passed = false;
    signInGate(req, res, () => { passed = true; });
    return { req, res, passed };
  };
  const waiting = Array.from({ length: UNCHECKED_AT_ONCE }, () => visit({}));
  const { req, res, passed } = visit({ turnstileToken: "junk" });
  assert.deepEqual([passed, res.locals.crowded], [true, true]);
  const attempt = await turnstile.loginAttempt(req, "somebody", "junk", res.locals);
  assert.deepEqual([attempt.refused.body.status, asked], ["turnstile-failed", 1]);
  for (const other of waiting) other.res.emit("close");
});

test("a request can be taken off this server's count and the shared one", async () => {
  const rows = new Map();
  const collection = { async updateOne({ _id }, { $inc }) {
    const count = rows.get(_id) ?? 0;
    if ($inc.count > 0 && count >= 1) return { matchedCount: 0, upsertedCount: 0 };
    rows.set(_id, count + $inc.count);
    return { matchedCount: 1, upsertedCount: 0 };
  } };
  for (const store of [async () => null, async () => collection]) {
    const limit = createRateLimit({ name: "x", windows: [{ limit: 1 }], secret: "s", store, message: "no" });
    const visit = () => new Promise(resolve => {
      const req = { notesClientIP: "192.0.2.1", socket: {} };
      limit(req, { set() { return this; }, status() { return this; }, json: () => resolve(null) }, () => resolve(req));
    });
    const first = await visit();
    await uncount(first);
    assert.equal(uncount(first), null);
    assert.ok(await visit());
    assert.equal(await visit(), null);
  }
  assert.deepEqual([...rows.values()], [1]);
});

test("the check counts as down after three failures in a row, not after one slow moment", async () => {
  let answer = "fail";
  let calls = 0;
  let time = Date.UTC(2030, 0, 1);
  const make = confirmMs => createTurnstile({ secret: "s", limitSecret: "l", origins: ["https://notes.example"], confirmMs, now: () => time,
    fetchRequest: async () => {
      calls++;
      await pause(5);
      if (answer === "fail") throw new Error("made-up failure");
      return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
    } });
  const req = { notesClientIP: "192.0.2.1", socket: {} };
  const ask = async check => (await check.verify(req, "token", "sign-in")).body.status;

  const slow = make(60000);
  // Calls that fail together are one failure, and an answer starts the count again.
  await Promise.all(Array.from({ length: 5 }, () => ask(slow)));
  assert.equal(await ask(slow), "turnstile-unavailable");
  assert.equal(slow.available(), true);
  answer = "refuse";
  assert.equal(await ask(slow), "turnstile-failed");
  answer = "fail";
  for (let i = 0; i < 2; i++) await ask(slow);
  assert.equal(slow.available(), true);
  await ask(slow);
  assert.equal(slow.available(), false);
  // Believed for a minute. One more failure then renews it; an answer ends it.
  time += 60000;
  assert.equal(slow.available(), true);
  await ask(slow);
  assert.equal(slow.available(), false);
  answer = "refuse";
  await ask(slow);
  assert.equal(slow.available(), true);

  // After one failure it finds out by itself, and stops asking once it knows.
  answer = "fail";
  calls = 0;
  const quick = make(5);
  await ask(quick);
  assert.equal(quick.available(), true);
  for (let i = 0; i < 100 && quick.available(); i++) await pause(10);
  assert.equal(quick.available(), false);
  await pause(50);
  assert.equal(calls, 3);
});
