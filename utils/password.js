import { randomBytes } from "node:crypto";
import { compare, getRounds, hash } from "bcrypt";
import { clientAddress } from "./client-address.js";
import { createWorkQueue } from "./work-queue.js";

// Every password hash uses this cost. The host has 0.1 CPU, so higher is too slow.
export const BCRYPT_COST = 10;

// Each hash takes the host about two seconds, and several at once starve every other request.
// The browser gives up after 15 seconds, so nobody waits longer than 10 for a turn. One address
// gets three of the seven places, and the limits are the same whether or not a username exists.
const hashing = createWorkQueue({ active: 1, waiting: 6, perKey: 3, maxWaitMs: 10000 });
const inTurn = (req, job) => hashing.run(clientAddress(req), job);

// This is the only file that calls bcrypt, so all of it waits in the one queue.
export const checkPassword = (req, password, stored) => inTurn(req, () => compare(password, stored));
export const hashPassword = (req, password) => inTurn(req, () => hash(password, BCRYPT_COST));
/** The new hash, or null if the current password is wrong. Both steps take one turn. */
export const replacePassword = (req, { password, stored, newPassword }) =>
  inTurn(req, async () => (await compare(password, stored)) ? hash(newPassword, BCRYPT_COST) : null);

// 429 and Retry-After, because the released app then says how long to wait. For a 503 it says
// that an account may have been created, which is not true here.
export const passwordsBusy = res => res.set("Retry-After", "10").status(429)
  .json({ status: "busy", message: "Notes is busy right now. Nothing was changed. Please try again in a few seconds." });
export const refuseWhenBusy = (req, res, next) => hashing.hasRoom(clientAddress(req)) ? next() : passwordsBusy(res);

export const needsRehash = stored => {
  // Never weaken a stronger hash.
  try { return getRounds(stored) < BCRYPT_COST; }
  catch { return false; }
};
// Unknown usernames still pay for one comparison, so reply time does not reveal them.
export const unknownUserHash = hash(randomBytes(32).toString("hex"), BCRYPT_COST);
