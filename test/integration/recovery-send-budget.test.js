import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createRecoverySendBudget } from "../../utils/recovery-send-budget.js";

test("Mongo budget shares atomic daily and hourly caps across instances and retains bounded hashed keys", { timeout: 180000 }, async t => {
  const mongo = await MongoMemoryServer.create();
  t.after(() => mongo.stop());
  const db = new MongoClient(mongo.getUri());
  await db.connect();
  t.after(() => db.close());
  const collection = db.db("synthetic").collection("recoveryBudget");
  const secondClient = new MongoClient(mongo.getUri());
  await secondClient.connect();
  t.after(() => secondClient.close());
  const collection2 = secondClient.db("synthetic").collection("recoveryBudget");
  let ts = Date.now();
  // Use noon UTC tomorrow so the actual TTL monitor never removes the fixtures early.
  ts = Math.floor(ts / 86_400_000) * 86_400_000 + 36 * 3_600_000;
  const secret = randomBytes(32).toString("hex");
  const makeLimiter = (store = collection) => createRecoverySendBudget({
    collection: () => store, secret, dailyLimit: 5, now: () => ts,
  });
  const a = makeLimiter();
  const b = makeLimiter(collection2);
  const first = await Promise.all(Array.from({ length: 14 }, (_, n) =>
    n % 2 ? a("Fixture@EXAMPLE.test") : b("fixture@example.TEST"),
  ));
  assert.equal(first.filter(Boolean).length, 3);
  assert.equal(await makeLimiter()("fixture@example.test"), false);
  const others = await Promise.all(Array.from({ length: 14 }, (_, n) =>
    (n % 2 ? a : b)(`other-${n}@example.test`),
  ));
  assert.equal(others.filter(Boolean).length, 2);
  assert.equal(await b("different@example.test"), false);
  const [doc] = await collection.find().toArray();
  assert.equal(doc.total, 5);
  assert.equal(Object.keys(doc.recipients).length, 3);
  assert.ok(Object.keys(doc.recipients).every(key => /^h\d+_[a-f0-9]{64}$/.test(key)));
  assert.equal(JSON.stringify(doc).includes("example.test"), false);
  assert.ok(doc.expiresAt instanceof Date);
  const ttl = (await collection.indexes()).find(i => i.name === "notes_recovery_send_budget_ttl");
  assert.deepEqual(ttl.key, { expiresAt: 1 });
  assert.equal(ttl.expireAfterSeconds, 0);
  ts += 86_400_000;
  const nextFixture = Array.from({ length: 6 }, () => a("fixture@example.test"));
  assert.equal((await Promise.all(nextFixture)).filter(Boolean).length, 3);
  ts += 3_600_000;
  assert.equal(await b("fixture@example.test"), true);
  assert.equal(await a("fixture@example.test"), true);
  assert.equal(await b("fixture@example.test"), false);
});
