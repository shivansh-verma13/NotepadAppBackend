import test from "node:test";
import assert from "node:assert/strict";
import { UserModel } from "../../models/user.js";
import { DEFAULT_MODEL, ProviderRejected } from "../../controllers/workers-ai.js";
import { PLACES, seedNotes, startWorld } from "./helpers.js";

for (const [where, place] of PLACES) test(`real local MongoDB: one account cannot take Ask, Tidy or sign-in from the others (${where})`, { timeout: 180000 }, async t => {
  const { start } = await startWorld(t, place);
  const config = { enabled: true, audience: "all", dailyNeurons: 9000, textModel: DEFAULT_MODEL, visionModel: DEFAULT_MODEL, askStyle: "checked" };
  let answer;
  const adapter = { run: input => answer(input) };
  const good = async ({ system, text }) => ({ usage: { input: 1000, output: 100 }, text: JSON.stringify(
    system.startsWith("You tidy") ? { title: "Buy milk", body: "Buy milk." }
      : { answers: [{ text: JSON.parse(text).lines[0].line, lines: [JSON.parse(text).lines[0].id] }] }) });
  answer = good;
  const { call, register } = await start({ ai: { config, adapter, rateLimit: 1000, timeoutMs: 5000, log: () => {} } });
  const people = [await register("load-a"), await register("load-b")];
  for (const person of people) {
    const now = { version: 1, at: new Date() };
    await UserModel.collection.updateOne({ username: person.username }, { $set: { aiConsent: { ask: now, tidy: now } } });
    person.id = (await UserModel.collection.findOne({ username: person.username }))._id;
    await seedNotes(person.id, [{ title: "Shed", content: "The paper kite is in the blue box.", revision: 0 }, { title: "Other", content: "Nothing here.", revision: 0 }]);
  }
  const [a, b] = people;
  const ask = who => call("/ai/ask", { method: "POST", body: { question: "Where is the paper kite?" }, cookie: who.cookie });
  const tidy = who => call("/ai/tidy", { method: "POST", body: { text: "um buy milk" }, cookie: who.cookie });
  const used = async (who, feature) => (await call("/ai/settings", { cookie: who.cookie })).body.features[feature].used;
  const usage = UserModel.db.db.collection("ai_usage");
  const pool = async feature => (await usage.findOne({ _id: /^g:/ }))[feature];

  // One question at a time for each account, and other accounts are not held up.
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  answer = async input => { await waiting; return good(input); };
  const together = Array.from({ length: 6 }, () => ask(a));
  const other = ask(b);
  setTimeout(release, 700);
  const replies = await Promise.all(together);
  assert.deepEqual(replies.map(reply => reply.body.status).sort(), ["answered", "busy", "busy", "busy", "busy", "busy"]);
  const busy = replies.find(reply => reply.status === 429);
  assert.ok(Number(busy.headers.get("retry-after")) >= 1);
  const answered = replies.find(reply => reply.status === 200).body;
  assert.deepEqual([answered.sources[0].quote, answered.used], ["The paper kite is in the blue box.", 1]);
  assert.equal((await other).body.status, "answered");
  answer = good;
  assert.equal((await ask(a)).body.used, 2);

  // Failing requests are given back, but stop at this account's share of the pool.
  answer = async () => { throw new TypeError("connection reset"); };
  const failing = [];
  for (let i = 0; i < 7; i++) failing.push((await tidy(a)).body.status);
  assert.deepEqual(failing, ["unusable", "unusable", "unusable", "unusable", "unusable", "used-up", "used-up"]);
  assert.equal(await used(a, "tidy"), 0);
  assert.equal(await pool("tidy"), 600);
  answer = good;
  assert.equal((await tidy(b)).body.status, "tidied");
  assert.equal(await used(b, "tidy"), 1);

  // A refusal by the provider costs nothing, so the number given back is limited too.
  answer = async () => { throw new ProviderRejected(); };
  const counts = [];
  for (let i = 0; i < 12; i++) {
    await tidy(b);
    counts.push(await used(b, "tidy"));
  }
  assert.deepEqual(counts, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 3]);
  answer = good;

  // Sign-in: known and unknown names meet the same limit, and a busy refusal is not a failed attempt.
  const logIn = (username, password = "a made-up password") => call("/user/login", { method: "POST", body: { username, password } });
  for (const name of ["load-a", "nobody-here"]) {
    const signIns = await Promise.all(Array.from({ length: 8 }, () => logIn(name)));
    const refusals = signIns.filter(reply => reply.status === 429);
    assert.ok(refusals.length >= 1 && refusals.length <= 5, String(refusals.length));
    assert.ok(refusals.every(reply => reply.body.status === "busy" && reply.headers.get("retry-after") === "10"));
    assert.ok(signIns.every(reply => [name === "load-a" ? 200 : 401, 429].includes(reply.status)));
  }
  assert.equal((await logIn("load-a")).status, 200);
  assert.equal((await logIn("load-a", "wrong password")).status, 401);
});
