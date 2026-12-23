import { randomBytes } from "node:crypto";
import { compare, getRounds, hash } from "bcrypt";
import { clientAddress } from "./client-address.js";
import { uncount } from "./rate-limit.js";
import { createWorkQueue } from "./work-queue.js";

// Every password hash uses this cost. The host has 0.1 CPU, so higher is too slow, and lower is
// not safe enough. This native library is already the fast one.
export const BCRYPT_COST = 10;

// Each hash takes the host about two seconds, and several at once starve every other request.
// The browser gives up after 15 seconds, so a turn must start within 11 of the request arriving.
// One address gets three of the nine places, and the limits are the same whether or not a
// username exists.
const START_WITHIN_MS = 11000;
const hashing = createWorkQueue({ active: 1, waiting: 8, perKey: 3, maxWaitMs: START_WITHIN_MS });
const inTurn = (req, job, { reserved = true, startWithin = START_WITHIN_MS } = {}) => hashing.run(clientAddress(req), job, {
  reserved, waitMs: startWithin - (Date.now() - (req.notesArrivedAt ?? Date.now())),
});

// This is the only file that calls bcrypt, so all of it waits in the one queue. Signed-in people,
// holders of a valid recovery code or link and checked sign-ups go ahead of unchecked sign-ins.
export const checkPassword = (req, password, stored, place) => inTurn(req, () => compare(password, stored), place);
export const hashPassword = (req, password) => inTurn(req, () => hash(password, BCRYPT_COST));
/** The new hash, or null if the current password is wrong. Both steps take one turn, so it starts sooner. */
export const replacePassword = (req, { password, stored, newPassword }) =>
  inTurn(req, async () => (await compare(password, stored)) ? hash(newPassword, BCRYPT_COST) : null,
    { startWithin: START_WITHIN_MS - 2000 });

// 429 and Retry-After, because the released app then says how long to wait. For a 503 it says
// that an account may have been created, which is not true here.
const sayBusy = res => res.set("Retry-After", "10").status(429)
  .json({ status: "busy", message: "Notes is busy right now. Nothing was changed. Please try again in a few seconds." });
/** The app sends a busy request again by itself, so it must not use up any of the person's limits. */
export const passwordsBusy = res => {
  const undone = uncount(res.req);
  return undone ? undone.then(() => sayBusy(res)) : sayBusy(res);
};
export const passwordRoom = req => hashing.hasRoom(clientAddress(req));
export const passwordsWaiting = () => hashing.waiting();
export const refuseWhenBusy = (req, res, next) => passwordRoom(req) ? next() : passwordsBusy(res);

export const needsRehash = stored => {
  // Never weaken a stronger hash.
  try { return getRounds(stored) < BCRYPT_COST; }
  catch { return false; }
};
// Unknown usernames still pay for one comparison, so reply time does not reveal them.
export const unknownUserHash = hash(randomBytes(32).toString("hex"), BCRYPT_COST);
