import { AiFailure } from "./ai-failure.js";

const DAY = 24 * 60 * 60 * 1000;
export const NEW_ACCOUNT_DAYS = 7;
// All new accounts together never take more than this part of a pool, however many there are.
export const NEW_ACCOUNTS_PART = 0.7;
// Kept back for the owner, when the owner's account is known.
export const OWNER_PART = 0.1;

// An account ID holds the time this server made it, and nobody can choose their own.
const madeAt = id => parseInt(id.slice(0, 8), 16) * 1000;

/** Who an account is for the shared pools: `fresh` accounts share a smaller part, the owner has all of it. */
export function createStanding({ config = {}, ownerId } = {}) {
  return (id, time) => {
    const owner = config.ownerId ?? ownerId;
    const isOwner = Boolean(owner) && id === owner;
    return {
      isOwner,
      ownerPart: owner ? OWNER_PART : 0,
      // With an audience of the owner or invited people, the owner has already chosen everyone.
      fresh: !isOwner && [undefined, "all"].includes(config.audience) && time - madeAt(id) < NEW_ACCOUNT_DAYS * DAY,
    };
  };
}

/**
 * How full a pool of `total` may be for one more request of `cost` to be let in. `spent` is what
 * this account took from it before. It stops once that is more than what is left, so a few
 * accounts can never empty a pool: somebody who has used little always finds room.
 */
export function ceilings(total, { isOwner, ownerPart, fresh }, cost, spent) {
  const kept = isOwner ? cost : Math.max(cost, spent);
  return {
    all: Math.floor(total * (isOwner ? 1 : 1 - ownerPart)) - kept,
    fresh: fresh ? Math.floor(total * NEW_ACCOUNTS_PART) - kept : null,
  };
}

const messages = {
  you: "You have used your Margin allowance. Try again after it resets.",
  share: "You have used a lot of Margin, and what is left is kept for other people. Try again after it resets.",
  "new-accounts": "Newer accounts have used up the part of Margin they share. Try again after it resets.",
  everyone: "Margin has reached its limit for everyone. Try again after it resets.",
};

/** `scope` says whose limit was reached: you, share, new-accounts or everyone. */
export const usedUp = (scope, resetsAt) => new AiFailure("used-up", { scope, message: messages[scope], resetsAt });

/** Why there was no room, given what the pool and its new-accounts part hold now. */
export function whoseLimit(total, standing, cost, used) {
  // The limits as they would be for somebody who had used nothing.
  const light = ceilings(total, standing, cost, 0);
  if (used.all > light.all) return "everyone";
  return light.fresh !== null && used.fresh > light.fresh ? "new-accounts" : "share";
}
