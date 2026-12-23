import test from "node:test";
import assert from "node:assert/strict";
import { ceilings, createStanding, usedUp, whoseLimit } from "../utils/fair-share.js";
import { sendFailure } from "../utils/ai-failure.js";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2030, 0, 15, 12);
const idMadeAt = time => Math.floor(time / 1000).toString(16).padStart(8, "0") + "a".repeat(16);

test("an account is new for its first seven days, unless it is the owner's or the owner chose who may use this", () => {
  const owner = idMadeAt(now - DAY);
  const newcomer = idMadeAt(now - DAY + 1000);
  const standing = createStanding({ config: { audience: "all", ownerId: owner } });
  assert.deepEqual(standing(newcomer, now), { isOwner: false, ownerPart: 0.1, fresh: true });
  assert.deepEqual(standing(owner, now), { isOwner: true, ownerPart: 0.1, fresh: false });
  assert.equal(standing(idMadeAt(now - 7 * DAY - 1000), now).fresh, false);
  assert.equal(createStanding({ config: { audience: "invited" } })(newcomer, now).fresh, false);
  // The owner may be known only from the server's settings, or not at all.
  assert.equal(createStanding({ ownerId: owner })(owner, now).isOwner, true);
  assert.deepEqual(createStanding()(newcomer, now), { isOwner: false, ownerPart: 0, fresh: true });
});

test("a pool closes sooner for heavy use and for new accounts, and never early for the owner", () => {
  const who = { isOwner: false, ownerPart: 0.1, fresh: true };
  assert.deepEqual(ceilings(1000, who, 50, 0), { all: 850, fresh: 650 });
  assert.deepEqual(ceilings(1000, who, 50, 300), { all: 600, fresh: 400 });
  assert.deepEqual(ceilings(1000, { ...who, fresh: false }, 50, 0), { all: 850, fresh: null });
  assert.deepEqual(ceilings(1000, { isOwner: true, ownerPart: 0.1, fresh: false }, 50, 300), { all: 950, fresh: null });
});

test("a refusal says whose limit it was", () => {
  const who = { isOwner: false, ownerPart: 0.1, fresh: true };
  assert.equal(whoseLimit(1000, who, 50, { all: 900, fresh: 300 }), "everyone");
  assert.equal(whoseLimit(1000, who, 50, { all: 700, fresh: 700 }), "new-accounts");
  assert.equal(whoseLimit(1000, who, 50, { all: 500, fresh: 500 }), "share");
  const sent = {};
  const res = { set() {}, status(code) { sent.code = code; return this; }, json(body) { sent.body = body; } };
  sendFailure(res, usedUp("new-accounts", new Date(now).toISOString()));
  assert.equal(sent.code, 429);
  assert.deepEqual([sent.body.status, sent.body.scope], ["used-up", "new-accounts"]);
  assert.match(sent.body.message, /^Newer accounts/);
});
