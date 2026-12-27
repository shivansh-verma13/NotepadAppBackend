import test from "node:test";
import assert from "node:assert/strict";
import { createWorkersAI, DEFAULT_MODEL, neuronsFor, ProviderRejected } from "../controllers/workers-ai.js";
import { createMeter } from "../controllers/ai-meter.js";
import { tidyText } from "../controllers/tidy-service.js";
import { readMarks, readPhoto } from "../controllers/photo-service.js";
import { readAiConfig } from "../utils/ai-access.js";
import { createQuota } from "../utils/ai-quota.js";
import { needsRehash } from "../utils/password.js";

const env = { NOTES_AI_ENABLED: "true", NOTES_AI_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), NOTES_AI_CLOUDFLARE_TOKEN: "fictional-test-token-123" };
const reply = value => ({ call: async () => JSON.stringify(value) });

test("configuration fails towards off", () => {
  const config = readAiConfig(env);
  assert.deepEqual([config.enabled, config.audience, config.dailyNeurons, config.askStyle], [true, "owner", 9000, "checked"]);
  assert.equal(readAiConfig({ ...env, NOTES_AI_AUDIENCE: "everyone" }).audience, "off");
  assert.equal(readAiConfig({ ...env, NOTES_AI_DAILY_NEURONS: "9501" }).enabled, false);
  assert.equal(readAiConfig({ ...env, NOTES_AI_TEXT_MODEL: "@cf/other/model" }).enabled, false);
  assert.equal(readAiConfig({ ...env, NOTES_AI_CLOUDFLARE_TOKEN: "" }).enabled, false);
  assert.equal(readAiConfig({ ...env, NOTES_AI_ASK_STYLE: "Quote" }).askStyle, "quotes");
});

test("the adapter builds the documented request and reads the reply and token use", async () => {
  const requests = [];
  const adapter = createWorkersAI({ account: "a".repeat(32), token: "fictional", fetchRequest: async (url, options) => {
    requests.push({ url, ...options, body: JSON.parse(options.body) });
    return Response.json({ success: true, result: { choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } } });
  } });
  const result = await adapter.run({ model: DEFAULT_MODEL, system: "rules", text: "words", image: Buffer.from([0xff, 0xd8, 0xff]), maxTokens: 50 });
  assert.deepEqual(result, { text: "{}", usage: { input: 100, output: 10 } });
  assert.ok(Math.abs(neuronsFor(DEFAULT_MODEL, result.usage) - 1.18183) < 1e-6);
  const [{ url, body, redirect }] = requests;
  assert.ok(url.endsWith(`/ai/run/${DEFAULT_MODEL}`));
  assert.equal(redirect, "error");
  assert.equal(body.max_completion_tokens, 50);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(body.messages[1].content[1].image_url.url, "data:image/jpeg;base64,/9j/");

  const failing = createWorkersAI({ account: "a", token: "b", fetchRequest: async () => new Response("private detail", { status: 429 }) });
  await assert.rejects(failing.run({ model: DEFAULT_MODEL, system: "s", text: "t", maxTokens: 1 }), error => error instanceof ProviderRejected && !error.message.includes("private"));
});

test("a refused call costs nothing and is returned; lost or unreadable replies keep the full charge", async () => {
  const rejected = new Response("no", { status: 503 });
  const cases = [
    [async () => rejected, [0, true]],
    [async () => { throw new TypeError("connection reset"); }, [70, false]],
    [async () => new Response("not json"), [70, false]],
    [async () => Response.json({ success: false }), [70, false]],
  ];
  for (const [fetchRequest, expected] of cases) {
    const settled = [];
    const quota = { reserve: async () => ({ settle: async (cost, { refund }) => settled.push([cost, refund]) }) };
    const meter = createMeter({ adapter: createWorkersAI({ account: "a", token: "b", fetchRequest }), quota, owner: "a".repeat(24), feature: "ask" });
    await assert.rejects(meter.call({ model: DEFAULT_MODEL, system: "s", text: "t", maxTokens: 1 }), { status: "unusable" });
    await meter.settle();
    assert.deepEqual(settled, [expected]);
  }
});

test("only weaker password hashes are replaced", () => {
  const stored = cost => `$2b$${cost}$${"a".repeat(53)}`;
  assert.deepEqual(["04", "09", "10", "11", "12"].map(cost => needsRehash(stored(cost))), [true, true, false, false, false]);
});

test("no call is made when the database cannot count it", async () => {
  for (const collection of [async () => null, async () => { throw new Error("database unavailable"); }]) {
    let calls = 0;
    const meter = createMeter({ adapter: { run: async () => { calls++; } }, quota: createQuota({ collection }), owner: "a".repeat(24), feature: "ask" });
    await assert.rejects(meter.call({ model: DEFAULT_MODEL }), { status: "unavailable" });
    assert.equal(calls, 0);
  }
});

test("a timeout or a reply without token use keeps the full charge", async () => {
  for (const run of [() => new Promise(() => {}), async () => ({ text: "{}", usage: null })]) {
    const settled = [];
    const quota = { reserve: async () => ({ settle: async cost => settled.push(cost) }) };
    const meter = createMeter({ adapter: { run }, quota, owner: "a".repeat(24), feature: "tidy", timeoutMs: 20 });
    await meter.call({ model: DEFAULT_MODEL }).catch(error => assert.equal(error.status, "timeout"));
    await meter.settle();
    assert.deepEqual(settled, [120]);
  }
});

test("tidy keeps the person's words and rejects added, lost or changed facts", async () => {
  const text = "um so the meeting is on friday at five do not forget the slides";
  const tidy = value => tidyText({ text, meter: reply(value), model: "fake" });
  assert.deepEqual(await tidy({ title: "Friday meeting", body: "The meeting is on Friday at 5.\nDo not forget the slides." }),
    { status: "tidied", title: "Friday meeting", body: "The meeting is on Friday at 5.\nDo not forget the slides." });
  for (const body of [
    "The meeting is on Friday at 5. Do not forget the slides or the projector.",
    "The meeting is on Friday at 5.",
    "The meeting is on Friday at 6. Do not forget the slides.",
    "The meeting is on Friday at 5. Forget the slides.",
  ]) assert.deepEqual(await tidy({ title: "Meeting", body }), { status: "unchanged" }, body);
  for (const [spoken, body] of [
    ["rent is 5000 deposit is 10000", "Rent is 10000, deposit is 5000."],
    ["Priya pays Rahul on Monday", "Rahul pays Priya on Monday."],
    ["do not call Sam do not email Asha", "Do not call Sam. Email Asha."],
    ["call Sam do not email Asha", "Do not call Sam. Email Asha."],
  ]) assert.deepEqual(await tidyText({ text: spoken, meter: reply({ title: "", body }), model: "fake" }), { status: "unchanged" }, body);
  const long = "buy rice lentils onions tomatoes garlic ginger salt sugar tea coffee";
  const shorter = body => tidyText({ text: long, meter: reply({ title: "", body }), model: "fake" });
  assert.equal((await shorter("Buy rice, lentils, onions, tomatoes, garlic, ginger, salt, sugar, tea.")).status, "tidied");
  assert.equal((await shorter("Buy rice, lentils, onions, tomatoes, garlic, ginger, salt, sugar.")).status, "unchanged");
  const retitled = await tidy({ title: "Quarterly budget review", body: "The meeting is on Friday at 5. Do not forget the slides." });
  assert.equal(retitled.title, "The meeting is on Friday at");
  await assert.rejects(tidyText({ text, meter: { call: async () => "not json" }, model: "fake" }), { status: "unusable" });
});

test("photo replies turn unsure marks into positions", async () => {
  assert.deepEqual(readMarks("Buy ⟦milk⟧ and ⟧ ⟦eggs"), { text: "Buy milk and  eggs", unsure: [{ start: 4, end: 8 }] });
  const read = value => readPhoto({ image: Buffer.from("x"), meter: reply(value), model: "fake" });
  assert.deepEqual(await read({ readable: true, title: "⟦List⟧", text: "Buy ⟦milk⟧" }),
    { status: "read", title: "List", text: "Buy milk", unsure: [{ start: 4, end: 8 }] });
  assert.deepEqual(await read({ readable: false }), { status: "unreadable" });
  assert.deepEqual(await read({ readable: true, text: "  " }), { status: "unreadable" });
  await assert.rejects(read({ words: "x" }), { status: "unusable" });
});

test("a spent daily allowance is told apart from a busy moment, and names no processor", async () => {
  const ask = async (body, status = 429) => {
    const adapter = createWorkersAI({ account: "a", token: "b", fetchRequest: async () => new Response(body, { status }) });
    const meter = createMeter({ adapter, owner: "o", feature: "ask", quota: { reserve: async () => ({ settle: async () => {} }) } });
    return meter.call({ model: DEFAULT_MODEL, system: "s", text: "t", maxTokens: 1 }).then(() => null, error => error);
  };
  const error = code => JSON.stringify({ success: false, errors: [{ code, message: "private detail" }] });
  for (const code of [3036, 4006]) {
    const spent = await ask(error(code));
    assert.deepEqual([spent.status, spent.code, spent.extra.scope], ["used-up", 429, "everyone"]);
    assert.ok(Date.parse(spent.extra.resetsAt) > Date.now() && spent.extra.resetsAt.endsWith("T00:00:00.000Z"));
    assert.ok(!JSON.stringify([spent.text, spent.extra]).includes("private"));
  }
  for (const other of [error(3040), "not json", "x".repeat(70_000), ""]) assert.equal((await ask(other)).status, "unusable");
  assert.equal((await ask(error(3036), 500)).status, "unusable");
});
