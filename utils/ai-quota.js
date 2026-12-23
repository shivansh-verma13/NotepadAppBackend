import { UserModel } from "../models/user.js";
import { AiFailure, overloaded } from "./ai-failure.js";

export const USER_LIMITS = Object.freeze({ ask: 20, photo: 5, tidy: 10 });
export const POOL_LIMITS = Object.freeze({ ask: 6000, photo: 1500, tidy: 1000 });
// The most one account can take from each pool in a day, whether or not its requests worked.
export const SHARE_LIMITS = Object.freeze({ ask: 1500, photo: 480, tidy: 600 });
export const DEFAULT_DAILY_NEURONS = 9000;
export const MAX_DAILY_NEURONS = 9500;
// Longer than the slowest Ask: two model calls with a queued search between them.
const BUSY_MS = 90000;
const DAY = 24 * 60 * 60 * 1000;
const DUPLICATE_KEY = 11000;
const timeoutMS = 3000;

function createStore() {
  let indexed;
  let indexReady;
  let warned = false;
  return async function collection() {
    // Never buffer a claim against a disconnected client.
    if (UserModel.db.readyState !== 1) return null;
    const db = UserModel.db.db;
    if (indexed !== db) {
      indexed = db;
      indexReady = undefined;
    }
    const store = db.collection("ai_usage");
    // The index only tidies old days away, so its failure never blocks counting.
    indexReady ??= store.createIndex({ expiresAt: 1 }, { name: "ai_usage_ttl", expireAfterSeconds: 0, timeoutMS })
      .catch(() => {
        if (!warned) console.warn("AI usage expiry index could not be created; it will be retried");
        warned = true;
        indexReady = undefined;
      });
    await indexReady;
    return store;
  };
}

const sharedStore = createStore();

async function claim(store, filter, update) {
  let result;
  try {
    result = await store.updateOne(filter, update, { upsert: true, timeoutMS });
  } catch (error) {
    // The row exists: either it is full or another server created it first. Recheck.
    if (error?.code !== DUPLICATE_KEY) throw error;
    result = await store.updateOne(filter, update, { timeoutMS });
  }
  return result.matchedCount === 1 || result.upsertedCount === 1;
}

/**
 * Daily AI allowance shared by every server through MongoDB. If MongoDB cannot
 * count a call, the call is refused.
 */
export function createQuota({ collection = sharedStore, cap = DEFAULT_DAILY_NEURONS, now = Date.now } = {}) {
  const day = time => new Date(time).toISOString().slice(0, 10);
  const nextReset = time => (Math.floor(time / DAY) + 1) * DAY;
  const userKey = (owner, time) => `u:${owner}:${day(time)}`;
  const resetsAt = () => new Date(nextReset(now())).toISOString();

  async function connected() {
    const store = await collection();
    if (!store) throw new AiFailure("unavailable");
    return store;
  }

  async function guarded(operation) {
    try { return await operation(); }
    catch (error) { throw error instanceof AiFailure ? error : new AiFailure("unavailable"); }
  }

  const usage = owner => guarded(async () => {
    const row = await (await connected()).findOne({ _id: userKey(owner, now()) }, { timeoutMS });
    return { ask: row?.ask ?? 0, photo: row?.photo ?? 0, tidy: row?.tidy ?? 0 };
  });

  /** True if there is room once the requests that are running now have reported their real cost. */
  async function onlyWaiting(store, { feature, neurons, time }) {
    const today = day(time);
    const [total, running] = await Promise.all([
      store.findOne({ _id: `g:${today}` }, { timeoutMS }),
      store.find({ _id: { $regex: `^u:.*:${today}$` }, busyUntil: { $gt: new Date(time) } }, { projection: { held: 1 }, timeoutMS }).toArray(),
    ]);
    const held = rows => rows.reduce((sum, row) => sum + (row.held?.neurons ?? 0), 0);
    return (total?.neurons ?? 0) - held(running) <= cap - neurons
      && (total?.[feature] ?? 0) - held(running.filter(row => row.held?.feature === feature)) <= POOL_LIMITS[feature] - neurons;
  }

  const reserve = (owner, feature, neurons) => guarded(async () => {
    const limit = USER_LIMITS[feature];
    const pool = POOL_LIMITS[feature];
    const share = SHARE_LIMITS[feature];
    // How much of the share is taken, and how many failed requests were not counted.
    const spent = `${feature}Neurons`;
    const refunds = `${feature}Refunds`;
    const usedUp = () => new AiFailure("used-up", { resetsAt: resetsAt() });
    if (neurons > cap || neurons > pool) throw usedUp();
    const store = await connected();
    const time = now();
    const id = userKey(owner, time);
    const globalId = `g:${day(time)}`;
    const expiresAt = new Date(nextReset(time) + DAY);
    const busyUntil = new Date(time + BUSY_MS);

    // 1. The person's count and share, and one request at a time.
    const claimed = await claim(store,
      { _id: id, [feature]: { $not: { $gte: limit } }, [spent]: { $not: { $gt: share - neurons } }, busyUntil: { $not: { $gt: new Date(time) } } },
      { $inc: { [feature]: 1, [spent]: neurons }, $set: { busyUntil, held: { feature, neurons } }, $setOnInsert: { expiresAt } });
    const row = await store.findOne({ _id: id }, { timeoutMS });
    if (!claimed) {
      // A request still running may give its count back, so it is not the end of the day yet.
      const running = row?.busyUntil > new Date(time);
      if (!running && ((row?.[feature] ?? 0) >= limit || (row?.[spent] ?? 0) > share - neurons)) throw usedUp();
      throw new AiFailure("busy", { resetsAt: new Date(row?.busyUntil ?? busyUntil).toISOString() });
    }
    const giveBack = () => store.updateOne({ _id: id, busyUntil },
      { $inc: { [feature]: -1, [spent]: -neurons }, $unset: { busyUntil: 1, held: 1 } }, { timeoutMS }).catch(() => {});

    // 2. The worst-case cost, from the feature pool and the total for everyone.
    let room;
    try {
      room = await claim(store,
        { _id: globalId, neurons: { $not: { $gt: cap - neurons } }, [feature]: { $not: { $gt: pool - neurons } } },
        { $inc: { neurons, [feature]: neurons }, $setOnInsert: { expiresAt } });
    } catch (error) {
      await giveBack();
      throw error;
    }
    if (!room) {
      await giveBack();
      throw await onlyWaiting(store, { feature, neurons, time }) ? overloaded(now()) : usedUp();
    }

    return {
      used: row?.[feature] ?? 1,
      limit,
      // 3. Correct the total. A null cost means unknown, so the full charge stays.
      async settle(actual, { refund = false } = {}) {
        try {
          const difference = actual === null ? 0 : Math.ceil(actual) - neurons;
          if (difference) {
            await store.updateOne({ _id: globalId }, { $inc: { neurons: difference, [feature]: difference } }, { timeoutMS });
          }
          // As many failures as requests are given back each day. After that they count.
          const uncounted = refund && (row?.[refunds] ?? 0) < limit;
          await store.updateOne({ _id: id, busyUntil }, {
            $unset: { busyUntil: 1, held: 1 },
            $inc: { [spent]: difference, ...(uncounted && { [feature]: -1, [refunds]: 1 }) },
          }, { timeoutMS });
        } catch {
          console.warn("AI usage could not be corrected; the full charge remains");
        }
      },
    };
  });

  return { usage, reserve, resetsAt };
}
