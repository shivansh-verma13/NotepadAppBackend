import test from "node:test";
import assert from "node:assert/strict";
import { createRecoverySendBudget, recoveryDailyLimit } from "../utils/recovery-send-budget.js";

test("daily cap stays bounded and invalid settings fail closed", () => {
  assert.equal(recoveryDailyLimit(), 30);
  assert.equal(recoveryDailyLimit("1"), 1);
  assert.equal(recoveryDailyLimit("50"), 50);
  for (const invalid of ["0", "-1", "51", "00", " 10", "1e1", "infinite", "", null]) {
    assert.equal(recoveryDailyLimit(invalid), null);
  }
});

test("budget denies without a store or positive acknowledgement, and retries index failures", async () => {
  let indexCalls = 0;
  let writeCalls = 0;
  const collection = {
    createIndex: async () => { if (++indexCalls === 1) throw new Error("synthetic index unavailable"); return "ttl"; },
    updateOne: async () => { writeCalls++; return { acknowledged: false, upsertedCount: 1 }; },
  };
  const args = { collection: () => collection, secret: "x".repeat(40), dailyLimit: 30 };
  const reserve = createRecoverySendBudget(args);
  assert.equal(await reserve("fixture@example.test"), false);
  assert.equal(writeCalls, 0);
  assert.equal(await reserve("fixture@example.test"), false);
  assert.equal(indexCalls, 2);
  assert.equal(writeCalls, 1);
  collection.updateOne = async () => { throw new Error("synthetic write unavailable"); };
  assert.equal(await reserve("fixture@example.test"), false);
  assert.equal(await createRecoverySendBudget({ ...args, collection: () => undefined })("fixture@example.test"), false);
  assert.equal(await createRecoverySendBudget({ ...args, dailyLimit: null })("fixture@example.test"), false);
});
