import test from "node:test";
import assert from "node:assert/strict";
import { createContactAlert } from "../utils/contact-alert.js";

const settings = { origins: ["https://notes.example"] };
const env = { NOTES_ALERT_EMAIL: "owner@example.test", NOTES_RECOVERY_FROM: "notes@example.test",
  NOTES_RECOVERY_PROVIDER: "brevo", NOTES_RECOVERY_BREVO_KEY: "made-up-key", NOTES_RECOVERY_ORIGIN: "https://notes.example" };

// Just enough of a MongoDB collection for one row per day; the integration test uses a real one.
function store() {
  const rows = new Map();
  const collection = {
    async updateOne(filter, { $inc, $set }) {
      const row = rows.get(filter._id);
      if (row && filter.count && !(row.count < filter.count.$lt && row.retryAt <= filter.retryAt.$lte)) {
        throw Object.assign(new Error("duplicate"), { code: 11000 });
      }
      rows.set(filter._id, { ...row, ...$set, ...($inc && { count: (row?.count ?? 0) + 1 }) });
      return row ? { matchedCount: 1 } : { matchedCount: 0, upsertedCount: 1 };
    },
  };
  return async () => collection;
}

test("one email a day, without anything the visitor wrote", async () => {
  const sent = [];
  let time = 0;
  const alert = createContactAlert({ settings, env, store: store(), now: () => time,
    fetchRequest: async (_url, options) => { sent.push(JSON.parse(options.body)); return { ok: true }; } });
  await alert("<a href=x>ignored</a>");
  time += 60 * 60 * 1000;
  await alert();
  await alert();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to[0].email, "owner@example.test");
  assert.match(sent[0].textContent, /https:\/\/notes\.example\/inbox/);
  assert.doesNotMatch(sent[0].textContent, /ignored/);
  time += 24 * 60 * 60 * 1000;
  await alert();
  assert.equal(sent.length, 2);
});

test("a failing provider is tried three times a day at most, ten minutes apart", async t => {
  t.mock.method(console, "warn", () => {});
  let attempts = 0;
  let time = 0;
  const alert = createContactAlert({ settings, env, store: store(), now: () => time,
    fetchRequest: async () => { attempts += 1; return { ok: false }; } });
  await alert();
  await alert();
  assert.equal(attempts, 1);
  for (let i = 0; i < 6; i += 1) { time += 10 * 60 * 1000; await alert(); }
  assert.equal(attempts, 3);
});

test("off without an address or a mail provider", () => {
  assert.equal(createContactAlert({ settings, env: { ...env, NOTES_ALERT_EMAIL: "" } }), null);
  assert.equal(createContactAlert({ settings, env: { NOTES_ALERT_EMAIL: "owner@example.test" } }), null);
});
