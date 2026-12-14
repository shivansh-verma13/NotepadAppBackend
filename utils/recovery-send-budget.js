import { createHmac } from "node:crypto";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const DEFAULT_DAILY_LIMIT = 30;
const DAILY_LIMIT_MAX = 50;
const ERROR_DUPLICATE_KEY = 11000;
const LIMIT_PER_RECIPIENT = 3;
const timeoutMS = 3000;

export function recoveryDailyLimit(raw) {
  if (raw === undefined) return DEFAULT_DAILY_LIMIT;
  // Invalid configuration disables sending rather than loosening defenses or breaking saved codes.
  if (typeof raw !== "string" || !/^[1-9][0-9]?$/.test(raw)) return null;
  const limit = Number(raw);
  return limit <= DAILY_LIMIT_MAX ? limit : null;
}

export function createRecoverySendBudget({ collection, secret, dailyLimit, now = Date.now }) {
  let indexedCollection;
  let indexReady;

  return async function reserve(email) {
    if (!Number.isInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > DAILY_LIMIT_MAX ||
        typeof secret !== "string" || secret.length < 32) return false;
    try {
      const store = collection();
      if (!store) return false;
      if (indexedCollection !== store) {
        indexedCollection = store;
        indexReady = undefined;
      }
      if (!indexReady) {
        const ensure = Promise.resolve(store.createIndex({ expiresAt: 1 }, {
          name: "notes_recovery_send_budget_ttl", expireAfterSeconds: 0, timeoutMS,
        })).catch(() => {
          if (indexReady === ensure) indexReady = undefined;
          return false;
        });
        indexReady = ensure;
      }
      if (!(await indexReady)) return false;

      const timestamp = now();
      const day = Math.floor(timestamp / DAY);
      const hour = Math.floor(timestamp / HOUR) % 24;
      // Rate-limit case variants together without changing the actual delivery address.
      // Do not collapse dots/plus aliases: their meaning varies by mail provider.
      const recipient = createHmac("sha256", secret).update("notes-recovery-send-budget-v1\0")
        .update(email.trim().toLowerCase()).digest("hex");
      const hourlyCounter = `recipients.h${hour}_${recipient}`;
      const filter = {
        _id: `notes-recovery-day-${day}`,
        total: { $lt: dailyLimit },
        $or: [{ [hourlyCounter]: { $exists: false } }, { [hourlyCounter]: { $lt: LIMIT_PER_RECIPIENT } }],
      };
      const update = {
        $inc: { total: 1, [hourlyCounter]: 1 },
        $setOnInsert: { expiresAt: new Date((day + 2) * DAY) },
      };
      let claimed;
      try {
        claimed = await store.updateOne(filter, update, { upsert: true, timeoutMS });
      } catch (error) {
        // Multiple workers can race to create a day's row. Recheck both limits,
        // including when this is a quota rejection on an already-existing row.
        if (error?.code !== ERROR_DUPLICATE_KEY) return false;
        claimed = await store.updateOne(filter, update, { timeoutMS });
      }
      return claimed.acknowledged === true && (claimed.matchedCount === 1 || claimed.upsertedCount === 1);
    } catch {
      // Loss of the limiter never results in an unbudgeted provider request.
      return false;
    }
  };
}
