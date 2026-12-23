import { randomBytes } from "node:crypto";
import { getRounds, hash } from "bcrypt";

// Every password hash uses this cost. The host has 0.1 CPU, so higher is too slow.
export const BCRYPT_COST = 10;

export const hashPassword = password => hash(password, BCRYPT_COST);
export const needsRehash = stored => {
  // Never weaken a stronger hash.
  try { return getRounds(stored) < BCRYPT_COST; }
  catch { return false; }
};
// Unknown usernames still pay for one comparison, so reply time does not reveal them.
export const unknownUserHash = hashPassword(randomBytes(32).toString("hex"));
