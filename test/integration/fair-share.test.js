import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { createQuota, SHARE_LIMITS } from "../../utils/ai-quota.js";
import { createVoiceQuota } from "../../utils/voice-quota.js";
import { createStanding } from "../../utils/fair-share.js";
import { RESERVED_NEURONS } from "../../controllers/ai-meter.js";
import { startDatabase } from "./helpers.js";

const DAY = 24 * 60 * 60 * 1000;
const noon = Date.UTC(2030, 0, 15, 12);
let serial = 0;
const account = age => Math.floor((noon - age) / 1000).toString(16).padStart(8, "0") + (serial++).toString(16).padStart(16, "0");
const accounts = (count, age) => Array.from({ length: count }, () => account(age));
const owner = account(400 * DAY);
const standing = createStanding({ config: { audience: "all", ownerId: owner } });

async function database(t) {
  await mongoose.connect(await startDatabase(t), { autoIndex: false });
  t.after(() => mongoose.disconnect());
  return () => mongoose.connection.db.collection("ai_usage");
}

/** Everyone takes turns until nobody gets any more. Resolves to what each was refused for. */
async function drain(people, take) {
  const refused = new Map();
  while (refused.size < people.length) {
    for (const person of people) {
      if (refused.has(person)) continue;
      await take(person).catch(error => refused.set(person, `${error.status}:${error.extra?.scope}`));
    }
  }
  return [...refused.values()];
}

test("real local MongoDB: a few accounts cannot empty the daily pools for the others", { timeout: 180000 }, async t => {
  const store = await database(t);
  const quota = createQuota({ now: () => noon, standing });
  // An abuser fails on purpose, so each request takes the most it can and is not counted.
  const abuse = feature => async person => (await quota.reserve(person, feature, RESERVED_NEURONS[feature])).settle(null, { refund: true });
  const letIn = async (person, feature) => (await quota.reserve(person, feature, RESERVED_NEURONS[feature])).settle(10);
  const total = async () => store().findOne({ _id: /^g:/ });

  for (const feature of ["ask", "photo", "tidy"]) {
    // Four accounts used to be enough to empty any pool. Now others, new ones too, still find room.
    await store().deleteMany({});
    assert.ok((await drain(accounts(4, DAY), abuse(feature))).every(reason => ["used-up:share", "used-up:you"].includes(reason)));
    for (const person of [...accounts(2, DAY), ...accounts(3, 30 * DAY), owner]) await letIn(person, feature);

    // Even many new accounts stop at the part they share, and hear why.
    await drain(accounts(150, DAY), abuse(feature));
    await assert.rejects(drain([account(DAY)], abuse(feature)).then(([reason]) => { throw new Error(reason); }), /used-up:new-accounts/);
    assert.ok((await total())[`${feature}New`] <= { ask: 4200, photo: 1050, tidy: 1400 }[feature]);
    await letIn(account(30 * DAY), feature);
  }

  // Accounts that waited a week can take more, but not the owner's part.
  await store().deleteMany({});
  await drain(accounts(100, 30 * DAY), abuse("ask"));
  await assert.rejects(quota.reserve(account(30 * DAY), "ask", 70), error => error.status === "used-up" && error.extra.scope === "everyone");
  assert.ok((await total()).ask <= 5400);
  for (let i = 0; i < 8; i++) await letIn(owner, "ask");
});

test("real local MongoDB: ordinary use by a small group of new accounts is never refused", { timeout: 180000 }, async t => {
  await database(t);
  const quota = createQuota({ now: () => noon, standing });
  // Everyone uses every request of the day, at a typical real cost.
  const day = [["ask", 20, 24], ["photo", 5, 27], ["tidy", 10, 12]];
  for (const [feature, count, cost] of day) {
    const people = accounts(4, DAY);
    for (let i = 0; i < count; i++) {
      for (const person of people) await (await quota.reserve(person, feature, RESERVED_NEURONS[feature])).settle(cost);
    }
    await assert.rejects(quota.reserve(people[0], feature, RESERVED_NEURONS[feature]), error => error.extra.scope === "you");
  }
  // One person alone can still reach the full share where the pool allows it.
  const alone = account(30 * DAY);
  let spent = 0;
  await drain([alone], async person => { await (await quota.reserve(person, "photo", 80)).settle(null, { refund: true }); spent += 80; });
  assert.ok(spent <= SHARE_LIMITS.photo && spent >= 320, String(spent));
});

test("real local MongoDB: the monthly voice allowance is divided the same way, and refunds leave no trace", { timeout: 180000 }, async t => {
  const store = await database(t);
  let time = noon;
  const quota = createVoiceQuota({ now: () => time, standing });
  // Two accounts speaking all day, every day, used to finish the month by themselves.
  const pair = accounts(2, 30 * DAY);
  for (let date = 1; date <= 30; date++) {
    time = Date.UTC(2030, 0, date, 12);
    await drain(pair, person => quota.reserve(person, 400));
  }
  const month = () => store().findOne({ _id: /^voice:/ });
  assert.ok((await month()).chars <= 185000, String((await month()).chars));
  await quota.reserve(account(30 * DAY), 400);
  await quota.reserve(owner, 400);

  // New accounts together stop at their part; the others and the fixed lines go on.
  await store().deleteMany({});
  time = noon;
  await drain(accounts(60, DAY), person => quota.reserve(person, 400));
  assert.ok((await month()).charsNew <= 210000);
  await assert.rejects(quota.reserve(account(DAY), 6000), error => error.extra.scope === "new-accounts" && error.extra.resetsAt === "2030-02-01T00:00:00.000Z");
  const before = await month();
  const person = account(30 * DAY);
  await (await quota.reserve(person, 400))();
  await (await quota.reserve(null, 40))();
  assert.deepEqual(await month(), before);
  assert.ok((await store().find({ _id: new RegExp(`^u:${person}:`) }).toArray()).every(row => row.chars === 0));
});
