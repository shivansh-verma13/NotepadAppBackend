import { UserModel } from "../models/user.js";
import { AiFailure } from "./ai-failure.js";
import { ceilings, createStanding, usedUp, whoseLimit } from "./fair-share.js";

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

// Adds to a row only while each counter in `most` is at or below its number, so parallel calls
// cannot pass a limit.
async function add(store, id, amount, most, expiresAt) {
  const limits = Object.entries(most);
  if (limits.some(([, value]) => value < 0)) return false;
  const filter = { _id: id, ...Object.fromEntries(limits.map(([field, value]) => [field, { $not: { $gt: value } }])) };
  const update = { $inc: Object.fromEntries(limits.map(([field]) => [field, amount])), $setOnInsert: { expiresAt } };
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
 * everyone, kept in MongoDB. If it cannot be counted, it is not spoken. The month is
 * divided like the AI pools; see fair-share.js.
 */
export function createVoiceQuota({ userDailyChars = DEFAULT_USER_DAILY_CHARS, monthlyChars = DEFAULT_MONTHLY_CHARS,
  collection = sharedStore, now = Date.now, standing = createStanding() } = {}) {
  /** `owner` is null for the fixed lines, which count for everyone only. Resolves to a refund. */
  async function reserve(owner, chars) {
    try {
      const store = await collection();
      if (!store) throw new AiFailure("unavailable");
      const time = now();
      const date = new Date(time);
      const tomorrow = (Math.floor(time / DAY) + 1) * DAY;
      const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      const month = date.toISOString().slice(0, 7);
      const dayId = `u:${owner}:voice:${date.toISOString().slice(0, 10)}`;
      const mineId = `u:${owner}:voice-month:${month}`;
      const monthId = `voice:${month}`;
      const keepUntil = new Date(nextMonth + 7 * DAY);
      const taken = [];
      const take = async (id, most, expiresAt) => {
        if (!await add(store, id, chars, most, expiresAt)) return false;
        taken.push([id, Object.keys(most)]);
        return true;
      };
      const giveBack = async () => {
        for (const [id, fields] of taken.splice(0)) {
          await store.updateOne({ _id: id }, { $inc: Object.fromEntries(fields.map(field => [field, -chars])) }, { timeoutMS })
            .catch(() => console.warn("Voice usage could not be corrected; the charge remains"));
        }
      };

      try {
        // The fixed lines are few and serve everyone, so they may use all of the month.
        let who = { isOwner: true, ownerPart: 0, fresh: false };
        let before = 0;
        if (owner) {
          if (!await take(dayId, { chars: userDailyChars - chars }, new Date(tomorrow + DAY))) {
            throw usedUp("you", new Date(tomorrow).toISOString());
          }
          who = standing(owner, time);
          await take(mineId, { chars: Infinity }, keepUntil);
          before = ((await store.findOne({ _id: mineId }, { timeoutMS }))?.chars ?? chars) - chars;
        }
        const most = ceilings(monthlyChars, who, chars, before);
        if (!await take(monthId, { chars: most.all, ...(who.fresh && { charsNew: most.fresh }) }, keepUntil)) {
          const total = await store.findOne({ _id: monthId }, { timeoutMS });
          throw usedUp(whoseLimit(monthlyChars, who, chars, { all: total?.chars ?? 0, fresh: total?.charsNew ?? 0 }),
            new Date(nextMonth).toISOString());
        }
      } catch (error) {
        await giveBack();
        throw error;
      }
      return giveBack;
    } catch (error) {
      throw error instanceof AiFailure ? error : new AiFailure("unavailable");
    }
  }
  return { reserve };
}
