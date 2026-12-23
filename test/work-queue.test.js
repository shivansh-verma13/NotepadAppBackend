import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createWorkQueue, QueueBusy } from "../utils/work-queue.js";
import { checkPassword, hashPassword, refuseWhenBusy, replacePassword, unknownUserHash } from "../utils/password.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

// Jobs that finish only when told to.
function world(options) {
  const queue = createWorkQueue({ active: 1, waiting: 2, maxWaitMs: 60000, ...options });
  const started = [];
  const end = {};
  const add = (key, name, extra) => queue.run(key, () => {
    started.push(name);
    return new Promise((resolve, reject) => { end[name] = { resolve, reject }; });
  }, extra);
  return { queue, started, end, add };
}

test("jobs run one at a time, in order, and are refused at once when the line is full", async () => {
  const { queue, started, end, add } = world();
  const jobs = [add("a", 1), add("b", 2), add("c", 3)];
  await tick();
  assert.deepEqual(started, [1]);
  assert.equal(queue.hasRoom("d"), false);
  await assert.rejects(add("d", 4), QueueBusy);
  // A failed job gives its place on, and one already let in goes first.
  const again = add("a", "again", { urgent: true });
  end[1].reject(new Error("failed"));
  await assert.rejects(jobs[0], /failed/);
  await tick();
  assert.deepEqual(started, [1, "again"]);
  end.again.resolve("done");
  assert.equal(await again, "done");
  await tick();
  end[2].resolve();
  await jobs[1];
  await tick();
  end[3].resolve();
  await jobs[2];
  assert.deepEqual(started, [1, "again", 2, 3]);
  assert.equal(queue.hasRoom("d"), true);
  assert.equal(await queue.run("d", () => "free again"), "free again");
});

test("one key cannot take every place, and nobody waits past the limit", async () => {
  const { started, end, add } = world({ waiting: 5, perKey: 2, maxWaitMs: 30 });
  const first = add("a", 1);
  const second = add("a", 2);
  await assert.rejects(add("a", 3), QueueBusy);
  const other = add("b", 4);
  await assert.rejects(second, QueueBusy);
  await assert.rejects(other, QueueBusy);
  end[1].resolve();
  await first;
  await tick();
  assert.deepEqual(started, [1]);
  const next = add("a", 5);
  await tick();
  end[5].resolve();
  await next;
});

test("password work is queued: one address gets three places, seven in all, and the rest hear that it is busy", async () => {
  const from = address => ({ notesClientIP: address, socket: {} });
  const stored = await hashPassword(from("192.0.2.1"), "a made-up password");
  const attempts = [
    ...[1, 2, 3, 4].map(() => checkPassword(from("192.0.2.1"), "a made-up password", stored)),
    // An unknown username is compared with a stand-in hash and waits in the same line.
    checkPassword(from("192.0.2.2"), "wrong", await unknownUserHash),
    ...[3, 4, 5, 6].map(last => checkPassword(from(`192.0.2.${last}`), "wrong", stored)),
  ];
  const settled = Promise.allSettled(attempts);
  let reply = {};
  const res = { set(name, value) { reply[name] = value; return this; }, status(code) { reply.code = code; return this; }, json(body) { reply.body = body; } };
  refuseWhenBusy(from("192.0.2.9"), res, () => assert.fail("the queue is full"));
  assert.deepEqual([reply.code, reply["Retry-After"], reply.body.status], [429, "10", "busy"]);
  const outcomes = (await settled).map(outcome => outcome.status === "fulfilled" ? outcome.value : outcome.reason instanceof QueueBusy ? "busy" : outcome.reason);
  assert.deepEqual(outcomes, [true, true, true, "busy", false, false, false, false, "busy"]);

  let free = false;
  refuseWhenBusy(from("192.0.2.9"), res, () => { free = true; });
  assert.equal(free, true);
  const change = password => replacePassword(from("192.0.2.1"), { password, stored, newPassword: "another made-up one" });
  assert.equal(await change("wrong"), null);
  assert.equal(await checkPassword(from("192.0.2.1"), "another made-up one", await change("a made-up password")), true);
});

test("nothing but utils/password.js calls bcrypt, so no route can skip the queue", () => {
  const root = new URL("../", import.meta.url);
  for (const folder of ["", "controllers/", "routes/", "utils/", "models/", "db/", "meeting-note/"]) {
    for (const file of readdirSync(new URL(folder, root)).filter(name => /\.m?js$/.test(name) && folder + name !== "utils/password.js")) {
      assert.doesNotMatch(readFileSync(new URL(folder + file, root), "utf8"), /["']bcrypt["']/, folder + file);
    }
  }
});
