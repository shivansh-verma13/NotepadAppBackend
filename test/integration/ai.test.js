import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { UserModel } from "../../models/user.js";
import { createQuota } from "../../utils/ai-quota.js";
import { DEFAULT_MODEL, ProviderRejected } from "../../controllers/workers-ai.js";
import { PLACES, startAtNewLimitWindow, startWorld } from "./helpers.js";

for (const [where, place] of PLACES) test(`real local MongoDB: AI access, consent, quotas, limits and uploads with a fake model (${where})`, { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { start } = await startWorld(t, place);
  const config = { enabled: true, audience: "owner", ownerId: undefined, dailyNeurons: 9000, textModel: DEFAULT_MODEL, visionModel: DEFAULT_MODEL, askStyle: "checked" };
  const seen = [];
  const logs = [];
  let answer = async input => {
    if (input.image) return { readable: true, title: "Page", text: "Buy ⟦milk⟧" };
    if (input.system.startsWith("List up to 10")) return { words: [] };
    if (input.system.startsWith("You tidy")) return { title: "Buy milk", body: "Buy milk." };
    const { lines } = JSON.parse(input.text);
    return { answers: [{ text: lines[0].line, lines: [lines[0].id] }] };
  };
  const adapter = { async run(input) {
    seen.push(input);
    return { text: JSON.stringify(await answer(input)), usage: { input: 1000, output: 100 } };
  } };
  const ai = { config, adapter, rateLimit: 1000, timeoutMs: 300, log: entry => logs.push(entry) };
  const { call, register, port, headers } = await start({ ai });
  const a = await register("ai-owner");
  const b = await register("ai-other");
  const idOf = async username => String((await UserModel.findOne({ username }))._id);
  const ownerId = await idOf(a.username);
  const otherId = await idOf(b.username);
  config.ownerId = ownerId;

  const post = (who, path, body) => call(`/ai/${path}`, { method: "POST", body, cookie: who.cookie });
  const settings = who => call("/ai/settings", { cookie: who.cookie });
  const consent = (who, feature, on, version = 1) => call("/ai/settings", { method: "PATCH", body: { feature, on, version }, cookie: who.cookie });
  const refused = async (result, code, status) => assert.deepEqual([(await result).status, (await result).body.status], [code, status]);
  const question = { question: "Where is the paper kite?" };
  await call("/notes/newNote", { method: "POST", body: { title: "Shed", content: "The paper kite is in the blue box." }, cookie: a.cookie });

  const first = await settings(a);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.equal(first.body.available, true);
  assert.deepEqual(first.body.features.ask, { on: false, version: 1, used: 0, limit: 20 });
  assert.deepEqual([first.body.features.photo.limit, first.body.features.tidy.limit], [5, 10]);
  assert.match(first.body.resetsAt, /T00:00:00\.000Z$/);
  assert.equal((await settings(b)).body.available, false);
  assert.equal((await call("/ai/settings")).status, 401);
  await refused(post(a, "ask", question), 403, "consent-needed");
  await refused(post(b, "ask", question), 403, "not-available");
  await refused(consent(b, "ask", true), 403, "not-available");
  await refused(consent(a, "ask", true, 0), 400, "old-version");
  await refused(call("/ai/settings", { method: "PATCH", body: { feature: "ask", on: true, version: 1, ownerId }, cookie: a.cookie }), 400, "invalid-input");
  assert.equal((await consent(a, "ask", true)).body.features.ask.on, true);
  assert.equal(seen.length, 0);

  const answered = await post(a, "ask", question);
  assert.equal(answered.status, 200);
  assert.equal(answered.headers.get("cache-control"), "no-store");
  assert.deepEqual([answered.body.status, answered.body.used, answered.body.limit], ["answered", 1, 20]);
  assert.deepEqual(answered.body.sentences, [{ text: "The paper kite is in the blue box.", sources: [0] }]);
  await refused(post(a, "ask", { ...question, ownerId: otherId }), 400, "invalid-input");
  await refused(post(a, "ask", { question: "x".repeat(501) }), 400, "invalid-input");
  const usage = UserModel.db.db.collection("ai_usage");
  const total = async () => (await usage.findOne({ _id: /^g:/ })).neurons;
  assert.equal(await total(), 12);
  assert.equal((await usage.findOne({ _id: new RegExp(`^u:${ownerId}`) })).busyUntil, undefined);
  assert.equal((await usage.indexes()).find(index => index.name === "ai_usage_ttl").expireAfterSeconds, 0);

  // Consent applies on the next request, and an old version asks again.
  await consent(a, "ask", false);
  await refused(post(a, "ask", question), 403, "consent-needed");
  await UserModel.collection.updateOne({ username: a.username }, { $set: { "aiConsent.ask": { version: 0, at: new Date() } } });
  assert.equal((await settings(a)).body.features.ask.on, false);
  await refused(post(a, "ask", question), 403, "consent-needed");
  await consent(a, "ask", true);

  config.audience = "off";
  await refused(post(a, "ask", question), 503, "off");
  assert.equal((await settings(a)).body.available, false);
  assert.equal((await consent(a, "tidy", false)).status, 200);
  config.audience = "invited";
  await refused(consent(b, "ask", true), 403, "not-available");
  await UserModel.collection.updateOne({ username: b.username }, { $set: { aiInvited: true } });
  assert.equal((await consent(b, "ask", true)).status, 200);

  // B's question never sees A's note.
  const calls = seen.length;
  assert.deepEqual((await post(b, "ask", question)).body, { status: "not-found", nearby: [], used: 0, limit: 20 });
  assert.equal(seen.length, calls);

  // A timeout keeps the whole claim and frees the person.
  const normal = answer;
  answer = () => new Promise(() => {});
  const before = await total();
  await refused(post(a, "ask", question), 504, "timeout");
  assert.equal(await total(), before + 70);
  // A refusal is free and does not use up one of the day's requests.
  const usedBefore = (await settings(a)).body.features.ask.used;
  const totalBefore = await total();
  answer = async () => { throw new ProviderRejected(); };
  await refused(post(a, "ask", question), 502, "unusable");
  assert.deepEqual([(await settings(a)).body.features.ask.used, await total()], [usedBefore, totalBefore]);
  answer = async () => "not an object";
  await refused(post(a, "ask", question), 502, "unusable");
  answer = normal;
  assert.equal((await post(a, "ask", question)).status, 200);

  await usage.updateOne({ _id: new RegExp(`^u:${ownerId}`) }, { $set: { ask: 20 } });
  const spent = await post(a, "ask", question);
  assert.deepEqual([spent.status, spent.body.status, typeof spent.body.resetsAt], [429, "used-up", "string"]);
  assert.ok(Number(spent.headers.get("retry-after")) >= 1);

  await consent(a, "tidy", true);
  assert.deepEqual((await post(a, "tidy", { text: "um buy milk" })).body, { status: "tidied", title: "Buy milk", body: "Buy milk." });
  await refused(post(a, "tidy", { text: "x".repeat(6001) }), 400, "invalid-input");

  await consent(a, "photo", true);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9]);
  const photo = (raw, type = "image/jpeg", cookie = a.cookie) => call("/ai/photo", { method: "POST", raw, type, cookie });
  assert.deepEqual((await photo(jpeg)).body, { status: "read", title: "Page", text: "Buy milk", unsure: [{ start: 4, end: 8 }] });
  await refused(photo(jpeg, "image/png"), 415, "wrong-type");
  await refused(photo(Buffer.from("not a photo")), 415, "wrong-type");
  await refused(photo(Buffer.alloc(600 * 1024 + 1, 0xff)), 413, "too-large");

  // Signed out is refused before any of the body arrives.
  const early = await new Promise((resolve, reject) => {
    const pending = request({ host: "127.0.0.1", port, method: "POST", path: "/notepad/ai/photo", headers: { ...headers(undefined, "image/jpeg"), "Content-Length": 500000 } }, response => {
      resolve(response.statusCode);
      pending.destroy();
    });
    pending.on("error", reject);
    pending.flushHeaders();
  });
  assert.equal(early, 401);

  // Logs carry only route, outcome, time, cost and a hash; replies name no processor.
  assert.ok(logs.length > 5);
  for (const entry of logs) assert.deepEqual(Object.keys(entry), ["route", "status", "ms", "neurons", "user"]);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(`kite|milk|${ownerId}`));
  assert.doesNotMatch(JSON.stringify([answered.body, spent.body, (await settings(a)).body]), /cloudflare|workers|gemma|granite|google/i);

  // Six POSTs a minute per person by default.
  const limited = await start({ ai: { ...ai, rateLimit: undefined } });
  const results = [];
  for (let i = 0; i < 7; i++) results.push(await limited.call("/ai/tidy", { method: "POST", body: {}, cookie: a.cookie }));
  assert.equal(results[6].status, 429);
  assert.equal(results[6].body.status, "too-many");

  // Parallel claims never pass a cap, and the next day starts again.
  await usage.deleteMany({});
  let time = Date.UTC(2030, 0, 1, 12);
  const quota = createQuota({ cap: 350, now: () => time });
  const people = Array.from({ length: 50 }, (_value, index) => index.toString(16).padStart(24, "0"));
  const outcomes = await Promise.allSettled(people.map(person => quota.reserve(person, "ask", 70)));
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 5);
  // The five that got in may cost less than they claimed, so the others are asked to wait.
  assert.ok(outcomes.filter(outcome => outcome.status === "rejected").every(outcome => outcome.reason.status === "overloaded"));
  assert.equal(await total(), 350);
  assert.equal((await quota.usage(people[0])).ask + (await Promise.all(people.slice(1).map(quota.usage))).reduce((sum, row) => sum + row.ask, 0), 5);
  // Once they really cost that much, the day is over.
  await Promise.all(outcomes.filter(outcome => outcome.status === "fulfilled").map(outcome => outcome.value.settle(null)));
  await assert.rejects(quota.reserve(people[49], "ask", 70), { status: "used-up" });
  time += 24 * 60 * 60 * 1000;
  const same = await Promise.allSettled(Array.from({ length: 50 }, () => quota.reserve(people[0], "photo", 30)));
  assert.equal(same.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.ok(same.filter(outcome => outcome.status === "rejected").every(outcome => outcome.reason.status === "busy"));
  await same.find(outcome => outcome.status === "fulfilled").value.settle(null);
  for (let i = 1; i < 5; i++) await (await quota.reserve(people[0], "photo", 30)).settle(1);
  await assert.rejects(quota.reserve(people[0], "photo", 30), { status: "used-up" });
  time += 24 * 60 * 60 * 1000;
  assert.equal((await quota.reserve(people[0], "photo", 30)).used, 1);
});
