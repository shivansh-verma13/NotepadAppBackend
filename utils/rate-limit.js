import { createHmac } from "node:crypto";
import { UserModel } from "../models/user.js";
import { createAuthLimiter } from "./auth-limiter.js";
import { clientAddress } from "./client-address.js";

const DUPLICATE_KEY = 11000;
const INDEX_RETRY_MS = 10 * 60 * 1000;
const timeoutMS = 3000;

export function createRateLimitStore(database = () => (UserModel.db.readyState === 1 ? UserModel.db.db : null), now = Date.now) {
  let indexed;
  let indexReady;
  let retryAt = 0;
  let warned = false;
  return async function collection() {
    // Never buffer a request against a disconnected client.
    const db = database();
    if (!db) return null;
    const store = db.collection("rate_limits");
    if (indexed !== db || (!indexReady && now() >= retryAt)) {
      indexed = db;
      // The index only tidies old windows away. Without it limits still count.
      indexReady = Promise.resolve()
        .then(() => store.createIndex({ expiresAt: 1 }, { name: "rate_limits_ttl", expireAfterSeconds: 0, timeoutMS }))
        .catch(() => {
          if (!warned) console.warn("Rate limit expiry index could not be created; it will be retried");
          warned = true;
          retryAt = now() + INDEX_RETRY_MS;
          indexReady = undefined;
        });
    }
    await indexReady;
    return store;
  };
}

export const sharedStore = createRateLimitStore();

export async function claim(collection, id, limit, resetAt) {
  const filter = { _id: id, count: { $lt: limit } };
  const update = { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(resetAt) } };
  let result;
  try {
    result = await collection.updateOne(filter, update, { upsert: true, timeoutMS });
  } catch (error) {
    // The row exists: either it is full or another server created it first. Recheck.
    if (error?.code !== DUPLICATE_KEY) throw error;
    result = await collection.updateOne(filter, update, { timeoutMS });
  }
  return result.matchedCount === 1 || result.upsertedCount === 1;
}

// What the limits below have counted for each request, and how to take it back.
const counted = new WeakMap();
const remember = (req, undo) => {
  if (counted.has(req)) counted.get(req).push(undo);
  else counted.set(req, [undo]);
};

/** Takes back everything a request was counted for, here and in MongoDB, or null if it was not counted. */
export function uncount(req) {
  const undo = req && counted.get(req);
  if (!undo) return null;
  counted.delete(req);
  return Promise.all(undo.map(async back => {
    try { await back(); }
    catch { console.warn("A refused request could not be taken off its limit"); }
  }));
}

/**
 * Fixed-window limits shared by every server through MongoDB, so they survive restarts.
 * A per-process limiter runs first; it remains in force if MongoDB cannot be reached.
 */
export function createRateLimit({ name, windows, secret, keyOf, message, code, maxKeys, now = Date.now, store = sharedStore }) {
  // Requests this server has no room to count. MongoDB alone must decide those.
  const overflow = new WeakMap();
  const local = windows.map(window => createAuthLimiter({
    ...window, maxKeys, now, keyOf, message, code, onFull: (req, resetAt) => overflow.set(req, resetAt), onCount: remember,
  }));

  const refuse = (res, time, resetAt) => res.set("Retry-After", String(Math.max(1, Math.ceil((resetAt - time) / 1000))))
    .status(429).json({ ...(code && { status: code }), message, resetsAt: new Date(resetAt).toISOString() });

  async function shared(req, res, next) {
    const time = now();
    let isCounted = false;
    try {
      const collection = await store();
      if (collection) {
        const key = createHmac("sha256", secret).update(String(keyOf?.(req, res) ?? clientAddress(req))).digest("hex");
        for (const { limit, windowMs = 15 * 60 * 1000 } of windows) {
          const window = Math.floor(time / windowMs);
          const resetAt = (window + 1) * windowMs;
          const id = `${name}:${windowMs}:${window}:${key}`;
          if (!(await claim(collection, id, limit, resetAt))) return refuse(res, time, resetAt);
          remember(req, () => collection.updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } }, { timeoutMS }));
        }
        isCounted = true;
      }
    } catch {
      console.warn("Shared rate limit unavailable; using this server's limit only");
    }
    if (!isCounted && overflow.has(req)) return refuse(res, time, overflow.get(req));
    return next();
  }

  return (req, res, next) => {
    const run = index => index === local.length
      ? shared(req, res, next)
      : local[index](req, res, () => run(index + 1));
    return run(0);
  };
}
