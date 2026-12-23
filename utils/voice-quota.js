import { UserModel } from "../models/user.js";
import { AiFailure } from "./ai-failure.js";

export const DEFAULT_USER_DAILY_CHARS = 6000;
export const DEFAULT_MONTHLY_CHARS = 300000;
const DAY = 24 * 60 * 60 * 1000;
const DUPLICATE_KEY = 11000;
const timeoutMS = 3000;

let indexed;
async function sharedStore() {
  // Never buffer a claim against a disconnected client.
  if (UserModel.db.readyState !== 1) return null;
  const db = UserModel.db.db;
  const store = db.collection("ai_usage");
  if (indexed !== db) {
    indexed = db;
    // The same index the AI quota makes. It only tidies old rows away.
    await store.createIndex({ expiresAt: 1 }, { name: "ai_usage_ttl", expireAfterSeconds: 0, timeoutMS }).catch(() => { indexed = undefined; });
  }
  return store;
}

// Adds to a row only while it stays within its limit, so parallel calls cannot pass it.
async function add(store, id, amount, limit, expiresAt) {
  if (amount > limit) return false;
  const filter = { _id: id, chars: { $not: { $gt: limit - amount } } };
  const update = { $inc: { chars: amount }, $setOnInsert: { expiresAt } };
  let result;
  try {
    result = await store.updateOne(filter, update, { upsert: true, timeoutMS });
  } catch (error) {
    // The row exists: either it is full or another request created it first. Recheck.
    if (error?.code !== DUPLICATE_KEY) throw error;
    result = await store.updateOne(filter, update, { timeoutMS });
  }
  return result.matchedCount === 1 || result.upsertedCount === 1;
}

/**
 * Characters sent to be spoken: a daily count per person and a monthly one for
 * everyone, kept in MongoDB. If it cannot be counted, it is not spoken.
 */
export function createVoiceQuota({ userDailyChars = DEFAULT_USER_DAILY_CHARS, monthlyChars = DEFAULT_MONTHLY_CHARS,
  collection = sharedStore, now = Date.now } = {}) {
  /** `owner` is null for the fixed lines, which count for everyone only. Resolves to a refund. */
  async function reserve(owner, chars) {
    try {
      const store = await collection();
      if (!store) throw new AiFailure("unavailable");
      const time = now();
      const date = new Date(time);
      const tomorrow = (Math.floor(time / DAY) + 1) * DAY;
      const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      const userId = owner && `u:${owner}:voice:${date.toISOString().slice(0, 10)}`;
      const monthId = `voice:${date.toISOString().slice(0, 7)}`;
      const usedUp = reset => new AiFailure("used-up", { resetsAt: new Date(reset).toISOString() });
      const giveBack = id => store.updateOne({ _id: id }, { $inc: { chars: -chars } }, { timeoutMS })
        .catch(() => console.warn("Voice usage could not be corrected; the charge remains"));

      if (userId && !(await add(store, userId, chars, userDailyChars, new Date(tomorrow + DAY)))) throw usedUp(tomorrow);
      let room = false;
      try { room = await add(store, monthId, chars, monthlyChars, new Date(nextMonth + 7 * DAY)); }
      finally { if (!room && userId) await giveBack(userId); }
      if (!room) throw usedUp(nextMonth);
      return async () => {
        await giveBack(monthId);
        if (userId) await giveBack(userId);
      };
    } catch (error) {
      throw error instanceof AiFailure ? error : new AiFailure("unavailable");
    }
  }
  return { reserve };
}
