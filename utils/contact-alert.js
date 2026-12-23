import { createRecoveryMailer, normalizeRecoveryEmail, readEmailRecoveryConfig } from "../routes/emailRecoveryRoutes.js";
import { sharedStore } from "./rate-limit.js";

const DAY = 24 * 60 * 60 * 1000;
const RETRY = 10 * 60 * 1000;
const ATTEMPTS = 3;
const DUPLICATE_KEY = 11000;
const timeoutMS = 3000;

// One try at a time. The row already exists when today's email was sent, is being sent or ran out of tries.
async function claimTry(collection, id, time, expiresAt) {
  try {
    const result = await collection.updateOne(
      { _id: id, count: { $lt: ATTEMPTS }, retryAt: { $lte: new Date(time) } },
      { $inc: { count: 1 }, $set: { retryAt: new Date(time + RETRY) }, $setOnInsert: { expiresAt } },
      { upsert: true, timeoutMS });
    return result.matchedCount === 1 || result.upsertedCount === 1;
  } catch (error) {
    if (error?.code === DUPLICATE_KEY) return false;
    throw error;
  }
}

/**
 * At most one email a day (UTC) saying that messages are waiting. It never carries
 * what a visitor wrote, so nobody can put words or links into the owner's mailbox.
 */
export function createContactAlert({ settings, env = process.env, fetchRequest, now = Date.now, store = sharedStore }) {
  const to = normalizeRecoveryEmail(env.NOTES_ALERT_EMAIL);
  // Sent through the same provider and sender as recovery emails.
  const mail = readEmailRecoveryConfig(settings, env);
  if (!to || !mail) return null;
  const send = createRecoveryMailer(mail, fetchRequest);

  return async function alert() {
    try {
      const collection = await store();
      if (!collection) return;
      const time = now();
      const day = Math.floor(time / DAY);
      const id = `contact-alert:${day}`;
      // A failed send may be tried again by a later message, ten minutes apart and three times at most.
      if (!(await claimTry(collection, id, time, new Date((day + 1) * DAY)))) return;
      await send({ to, subject: "New messages in Notes",
        text: `Someone wrote to you from the Contact us page.\n\nSign in and open ${mail.origin}/inbox to read it.\n\nYou get at most one of these a day.` });
      await collection.updateOne({ _id: id }, { $set: { count: ATTEMPTS } }, { timeoutMS });
    } catch {
      console.warn("The new-message email could not be sent");
    }
  };
}
