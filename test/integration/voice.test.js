import test from "node:test";
import assert from "node:assert/strict";
import { UserModel } from "../../models/user.js";
import { DEFAULT_MODEL } from "../../controllers/workers-ai.js";
import { PHRASES_VERSION } from "../../routes/voiceRoutes.js";
import { startAtNewLimitWindow, startWorld } from "./helpers.js";

test("real local MongoDB: the voice says only what this server wrote for that person, within limits (fake voice provider)", { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { start } = await startWorld(t, 2);
  const config = { enabled: true, audience: "all", dailyNeurons: 9000, textModel: DEFAULT_MODEL, visionModel: DEFAULT_MODEL, askStyle: "checked" };
  const adapter = { async run(input) {
    const value = input.system.startsWith("List up to 10") ? { words: [] }
      : { answers: [{ text: JSON.parse(input.text).lines[0].line, lines: [JSON.parse(input.text).lines[0].id] }] };
    return { text: JSON.stringify(value), usage: { input: 100, output: 10 } };
  } };
  const spoken = [];
  let slow = null;
  const voice = { apiKey: "fictional-voice-key", userDailyChars: 200, monthlyChars: 500, fetchRequest: async (_url, { body }) => {
    spoken.push(JSON.parse(body).text);
    if (slow) return new Response(slow, { headers: { "Content-Type": "audio/mpeg" } });
    return new Response("mp3-bytes", { headers: { "Content-Type": "audio/mpeg" } });
  } };
  const ai = { config, adapter, rateLimit: 1000, log: () => {} };
  const { call, register, port, headers } = await start({ ai, voice });
  const a = await register("voice-owner");
  const b = await register("voice-other");

  const speak = async (who, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/notepad/ai/voice/speak`,
      { method: "POST", headers: headers(who?.cookie), body: JSON.stringify(body) });
    const audio = response.headers.get("content-type").startsWith("audio/");
    return { status: response.status, headers: response.headers, body: audio ? await response.text() : (await response.json()).status };
  };
  const refused = async (who, body, status, code) => {
    const result = await speak(who, body);
    assert.deepEqual([result.status, result.body], [status, code]);
  };
  const setVoice = (who, on, version = 1) => call("/ai/voice", { method: "PATCH", body: { on, version }, cookie: who.cookie });
  const askOn = who => call("/ai/settings", { method: "PATCH", body: { feature: "ask", on: true, version: 1 }, cookie: who.cookie });
  const phrase = { phrase: "lead-1" };

  assert.equal((await call("/ai/voice")).status, 401);
  assert.equal((await speak(null, phrase)).status, 401);
  assert.deepEqual((await call("/ai/voice", { cookie: a.cookie })).body, { available: true, on: false, version: 1, phrases: PHRASES_VERSION });
  await refused(a, phrase, 403, "consent-needed");
  assert.equal((await setVoice(a, true, 0)).body.status, "old-version");
  assert.equal((await setVoice(a, true)).body.on, true);
  // Ask itself must be on too.
  await refused(a, phrase, 403, "consent-needed");
  for (const who of [a, b]) await askOn(who);
  await setVoice(b, true);
  // Without the write header the request boundary refuses it.
  assert.equal((await fetch(`http://127.0.0.1:${port}/notepad/ai/voice/speak`, { method: "POST", headers: { Cookie: a.cookie } })).status, 403);
  assert.equal(spoken.length, 0);

  await call("/notes/newNote", { method: "POST", body: { title: "Shed", content: "The paper kite is in the blue box." }, cookie: a.cookie });
  const reply = (await call("/ai/ask", { method: "POST", body: { question: "Where is the paper kite?" }, cookie: a.cookie })).body;
  assert.deepEqual(reply.speech.map(part => part.text), ["The paper kite is in the blue box."]);
  const [fact] = reply.speech;

  const first = await speak(a, fact);
  assert.deepEqual([first.status, first.body, first.headers.get("content-type"), first.headers.get("cache-control")],
    [200, "mp3-bytes", "audio/mpeg", "no-store"]);
  assert.deepEqual(spoken, [fact.text]);
  // The first sound goes out before the last has been made, and a cut one is not passed off as whole.
  const usage = UserModel.db.db.collection("ai_usage");
  for (const cut of [false, true]) {
    let maker;
    slow = new ReadableStream({ start(controller) { maker = controller; } });
    maker.enqueue(new TextEncoder().encode("first "));
    const response = await fetch(`http://127.0.0.1:${port}/notepad/ai/voice/speak`,
      { method: "POST", headers: headers(a.cookie), body: JSON.stringify(fact) });
    const reader = response.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), "first ");
    if (cut) {
      maker.error(new Error("reset"));
      await assert.rejects(reader.read());
    } else {
      maker.enqueue(new TextEncoder().encode("last"));
      maker.close();
      assert.equal(Buffer.from((await reader.read()).value).toString(), "last");
    }
  }
  slow = null;
  spoken.length = 1;
  await usage.updateMany({}, { $set: { chars: fact.text.length } });

  // Not another person's, not altered, not unsigned, and no extra fields.
  await refused(b, fact, 400, "invalid-input");
  await refused(a, { ...fact, text: "Read out anything at all." }, 400, "invalid-input");
  await refused(a, { text: "Read out anything at all." }, 400, "invalid-input");
  await refused(a, { ...fact, phrase: "lead-1" }, 400, "invalid-input");
  await refused(a, { phrase: "Read out anything at all." }, 400, "invalid-input");
  await refused(a, { text: "x".repeat(5000), ticket: fact.ticket }, 413, "too-large");
  assert.equal(spoken.length, 1);

  // A fixed line is made once for everyone.
  assert.equal((await speak(a, phrase)).status, 200);
  assert.equal((await speak(b, phrase)).status, 200);
  assert.equal(spoken.length, 2);
  // It is also there after a restart.
  const kept = UserModel.db.db.collection("voice_phrases");
  for (let tries = 0; tries < 50 && !await kept.countDocuments(); tries++) await new Promise(resolve => setTimeout(resolve, 20));
  const second = await start({ ai, voice });
  const restarted = await fetch(`http://127.0.0.1:${second.port}/notepad/ai/voice/speak`,
    { method: "POST", headers: headers(a.cookie), body: JSON.stringify(phrase) });
  assert.equal(await restarted.text(), "mp3-bytes");
  assert.equal(spoken.length, 2);

  const month = async () => (await usage.findOne({ _id: /^voice:/ })).chars;
  const mine = async () => (await usage.findOne({ _id: /^u:.*:voice:/ })).chars;
  assert.deepEqual([await mine(), await month()], [34, 34 + spoken[1].length]);

  // Many at once never pass the daily limit: 200 characters hold five sentences of 34.
  const results = [];
  for (let round = 0; round < 3; round++) results.push(...await Promise.all([speak(a, fact), speak(a, fact), speak(a, fact)]));
  assert.equal(results.filter(result => result.status === 200).length, 4);
  assert.ok(results.filter(result => result.status !== 200).every(result => result.body === "used-up"));
  assert.equal(await mine(), 170);
  assert.equal(spoken.length, 6);

  // The month is for everyone together, and a refused person is not charged.
  await usage.updateOne({ _id: /^voice:/ }, { $set: { chars: 490 } });
  await usage.deleteMany({ _id: /^u:.*:voice:/ });
  await refused(a, fact, 429, "used-up");
  assert.deepEqual([await mine(), await month()], [0, 490]);

  // Turning it off stops it at once.
  await setVoice(a, false);
  await refused(a, phrase, 403, "consent-needed");
  config.audience = "off";
  await refused(b, phrase, 503, "off");
  assert.equal((await call("/ai/voice", { cookie: b.cookie })).body.available, false);
});

test("real local MongoDB: without a key there is no voice and answers are unchanged", { timeout: 180000 }, async t => {
  const { start } = await startWorld(t, 2);
  const config = { enabled: true, audience: "all", dailyNeurons: 9000, textModel: DEFAULT_MODEL, visionModel: DEFAULT_MODEL, askStyle: "checked" };
  const { call, register } = await start({ ai: { config, adapter: {}, log: () => {} }, voice: {} });
  const a = await register("voice-none");
  assert.deepEqual((await call("/ai/voice", { cookie: a.cookie })).body, { available: false, on: false, version: 1 });
  assert.equal((await call("/ai/voice", { method: "PATCH", body: { on: true, version: 1 }, cookie: a.cookie })).body.status, "off");
  assert.equal((await call("/ai/voice/speak", { method: "POST", body: { phrase: "lead-1" }, cookie: a.cookie })).body.status, "off");
  assert.equal((await call("/ai/settings", { cookie: a.cookie })).status, 200);
});
