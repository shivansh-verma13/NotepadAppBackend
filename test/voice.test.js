import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceService, SPEAK_URL, TIMEOUT_MS } from "../controllers/voice-service.js";
import { readVoiceConfig, voiceTickets } from "../routes/voiceRoutes.js";
import { createPhraseStore, KEEP_MS } from "../utils/voice-phrases.js";
import { createVoiceQuota } from "../utils/voice-quota.js";
import { answerSpeech, MAX_SPEECH_CHARS, PHRASES, SPEECH_PART_CHARS } from "../utils/voice-script.js";
import { createTickets, TICKET_MS } from "../utils/voice-ticket.js";

const owner = "a".repeat(24);
const audio = (body = "mp3-bytes") => new Response(body, { headers: { "Content-Type": "audio/mpeg" } });
const heard = async sound => {
  const chunks = [];
  for await (const chunk of sound) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};
const tick = () => new Promise(resolve => setImmediate(resolve));
/** A provider reply whose sound arrives when the test says so. */
function slowReply() {
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  const encoder = new TextEncoder();
  return { response: new Response(body, { headers: { "Content-Type": "audio/mpeg" } }),
    send: text => controller.enqueue(encoder.encode(text)), end: () => controller.close(), fail: () => controller.error(new Error("reset")) };
}
const freeQuota = () => {
  const counted = [];
  return { counted, reserve: async (who, chars) => {
    counted.push([who, chars]);
    return async () => counted.push([who, -chars]);
  } };
};

test("configuration fails towards no voice", () => {
  assert.equal(readVoiceConfig({}).apiKey, undefined);
  assert.deepEqual(readVoiceConfig({ DEEPGRAM_API_KEY: "fictional" }), { apiKey: "fictional", userDailyChars: 6000, monthlyChars: 300000 });
  for (const value of ["0", "lots", "-1"]) {
    assert.equal(readVoiceConfig({ DEEPGRAM_API_KEY: "fictional", NOTES_VOICE_MONTHLY_CHARS: value }).apiKey, undefined);
    assert.equal(readVoiceConfig({ DEEPGRAM_API_KEY: "fictional", NOTES_VOICE_DAILY_CHARS: value }).apiKey, undefined);
  }
});

test("a ticket holds only for the same person, the same words and its hour", () => {
  let time = 1_800_000_000_000;
  const tickets = createTickets("s".repeat(64), () => time);
  const ticket = tickets.issue(owner, "Rent is due on the 5th.");
  assert.equal(tickets.valid(owner, "Rent is due on the 5th.", ticket), true);
  assert.equal(tickets.valid("b".repeat(24), "Rent is due on the 5th.", ticket), false);
  assert.equal(tickets.valid(owner, "Rent is due on the 6th.", ticket), false);
  assert.equal(createTickets("t".repeat(64), () => time).valid(owner, "Rent is due on the 5th.", ticket), false);
  const later = String(time + 10 * TICKET_MS) + ticket.slice(13);
  for (const bad of [undefined, "", "1.2", later]) assert.equal(tickets.valid(owner, "Rent is due on the 5th.", bad), false);
  time += TICKET_MS + 1;
  assert.equal(tickets.valid(owner, "Rent is due on the 5th.", ticket), false);
});

test("facts are spoken without fillers, control marks or where they came from", () => {
  const spoken = answerSpeech({
    sentences: [{ text: "- Rent is due on the 5th" }, { text: 'See https://example.test/x {pause:3000ms} \\{"word": "a"\\}' }, { text: "word ".repeat(200) }],
    sources: [{ title: "Flat visit" }, { title: "Flat visit" }],
  });
  assert.equal(spoken[0], "Rent is due on the 5th.");
  assert.ok(spoken.every(text => text.length <= MAX_SPEECH_CHARS && !/[{}\\]|https?:/.test(text)));
  assert.ok(spoken.every(text => !/Flat visit|your note/i.test(text)));
  assert.deepEqual(answerSpeech({ sentences: [], sources: [{ title: "A" }] }), []);
});

test("the voice drops openings that say which note or line a fact came from", () => {
  for (const [written, said] of [
    ["You wrote: the rent is due on the 5th.", "The rent is due on the 5th."],
    ["I found it in your note Flat visit. You wrote that the rent is due.", "The rent is due."],
    ["Your note says the keys are with Sam.", "The keys are with Sam."],
    ['According to your note "Flat visit", the lease ends in May.', "The lease ends in May."],
    ["You wrote to the landlord on Monday.", "You wrote to the landlord on Monday."],
    ["Your notes say nothing was paid.", "Your notes say nothing was paid."],
  ]) assert.deepEqual(answerSpeech({ sentences: [{ text: written }] }), [said], written);
});

const spoken = text => answerSpeech({ sentences: [{ text }], sources: [] });

test("long answers are spoken in short parts that end at a sentence or clause and lose no words", () => {
  const text = "Remember that the landlord will return the deposit after the inspection, which is planned for the end of the lease. "
    + "The keys go back to the office; the meter reading is noted on the same visit by the caretaker before anyone leaves the building.";
  const parts = spoken(text);
  assert.ok(parts.length > 2 && parts.every(part => part.length <= SPEECH_PART_CHARS), parts.join(" | "));
  assert.equal(parts.join(" "), text);
  assert.ok(parts.slice(0, -1).some(part => /[,;.]$/.test(part)));
  assert.ok(TIMEOUT_MS >= 20000);
});

test("a part never ends inside a date, time, amount, number or filler", () => {
  const protectedText = ["12 December 2026", "December 12, 2026", "Monday, 12 May", "10:30 a.m.", "Rs. 5,000", "₹ 2 lakh",
    "98765 43210", "5 to 7 days", "3rd of June", "Yeah, um, that"];
  // Slide each one across the part limit, so every place inside it is tried.
  for (const keep of protectedText) {
    for (let before = 70; before <= 105; before++) {
      const text = "a ".repeat(before).slice(0, before).trim() + " " + keep + " and then some more words follow here to make it long enough.";
      const parts = spoken(text);
      assert.ok(parts.some(part => part.includes(keep)), `${keep} at ${before}: ${parts.join(" | ")}`);
    }
  }
});

test("every request is opted out, keeps the key in its header, and a fixed line is made once", async () => {
  const requests = [];
  const quota = freeQuota();
  const service = createVoiceService({ apiKey: "fictional-key", quota, fetchRequest: async (url, options) => {
    requests.push({ url, ...options });
    return audio();
  } });
  const both = await Promise.all([service.phrase("lead-1"), service.phrase("lead-1")]);
  await service.phrase("lead-1");
  await service.words(owner, "Rent is due on the 5th.");
  assert.equal(requests.length, 2);
  assert.deepEqual([await heard(both[0]), await heard(both[1])], ["mp3-bytes", "mp3-bytes"]);
  for (const { url, headers, redirect } of requests) {
    assert.equal(url, SPEAK_URL);
    assert.match(url, /\/v2\/speak\?model=flux-colin-en&.*mip_opt_out=true/);
    assert.equal(headers.Authorization, "Token fictional-key");
    assert.equal(redirect, "error");
  }
  assert.deepEqual(JSON.parse(requests[0].body), { text: PHRASES["lead-1"] });
  assert.deepEqual(quota.counted, [[null, PHRASES["lead-1"].length], [owner, 23]]);
  for (const id of ["nope", "__proto__", "toString"]) await assert.rejects(service.phrase(id), { status: "invalid-input" });
});

test("a refusal is refunded; lost, slow, oversized or wrong replies are charged and never cached", async () => {
  const cases = [
    [async () => new Response("private detail", { status: 401 }), "unavailable", 0],
    [async () => { throw new TypeError("reset"); }, "unavailable", 1],
    [async (_url, { signal }) => new Promise((_, reject) => {
      const keep = setInterval(() => {}, 1000);
      signal.addEventListener("abort", () => { clearInterval(keep); reject(signal.reason); });
    }), "timeout", 1],
    [async () => audio("x".repeat(200)), "unusable", 1],
    [async () => audio(""), "unusable", 1],
    [async () => new Response("{}", { headers: { "Content-Type": "application/json" } }), "unusable", 1],
  ];
  for (const [fetchRequest, status, charged] of cases) {
    const quota = freeQuota();
    let calls = 0;
    const service = createVoiceService({ apiKey: "k", quota, timeoutMs: 20, maxBytes: 100,
      fetchRequest: (...request) => { calls++; return fetchRequest(...request); } });
    await assert.rejects(service.phrase("lead-1"), { status });
    await assert.rejects(service.phrase("lead-1"), { status });
    assert.equal(calls, 2);
    assert.equal(quota.counted.reduce((sum, [, chars]) => sum + Math.sign(chars), 0), charged * 2);
  }
});

test("only a few requests run at once, for one person and for everyone", async () => {
  const waiting = [];
  const service = createVoiceService({ apiKey: "k", quota: freeQuota(), fetchRequest: () => new Promise(resolve => waiting.push(resolve)) });
  const running = [];
  for (const who of ["one", "one", "one", "two", "two", "two"]) running.push(service.words(who, "Hello."));
  await assert.rejects(service.words("one", "Hello."), { status: "busy" });
  await assert.rejects(service.words("three", "Hello."), { status: "busy" });
  await new Promise(resolve => setImmediate(resolve));
  waiting.splice(0).forEach(resolve => resolve(audio()));
  await Promise.all((await Promise.all(running)).map(heard));
  await tick();
  const after = service.words("one", "Hello.");
  await new Promise(resolve => setImmediate(resolve));
  waiting[0](audio());
  await after;
});

test("sound is passed on as it arrives, and its place is given back once it has all come or nobody listens", async () => {
  const replies = [slowReply(), slowReply(), slowReply()];
  const signals = [];
  const service = createVoiceService({ apiKey: "k", quota: freeQuota(), fetchRequest: async (_url, { signal }) => {
    signals.push(signal);
    return replies[signals.length - 1].response;
  } });
  const gone = new AbortController();
  const starting = service.words(owner, "One.", gone.signal);
  await tick();
  replies[0].send("first ");
  const sound = await starting;
  const reader = sound[Symbol.asyncIterator]();
  assert.equal(Buffer.from((await reader.next()).value).toString(), "first ");
  gone.abort();
  assert.equal(signals[0].aborted, true);

  // Cut off half way: the listener is told, so it is never taken for the whole.
  const cut = service.words(owner, "Two.");
  await tick();
  replies[1].send("half");
  const half = await cut;
  replies[1].fail();
  await assert.rejects(heard(half), { status: "unavailable" });

  // Still arriving, but its place is held only until it has all come, not until it is read.
  const last = service.words(owner, "Three.");
  await tick();
  replies[2].send("all");
  replies[2].end();
  assert.equal(await (await last).finished, true);
  assert.equal(await heard(await last), "all");
});

test("a fixed line is kept for the next server start, but never half of one", async () => {
  const rows = new Map();
  let time = 1_800_000_000_000;
  const collection = () => ({
    findOne: async ({ _id }) => rows.get(_id) ?? null,
    updateOne: async ({ _id }, { $set }) => { rows.set(_id, { audio: { buffer: $set.audio }, at: $set.at }); },
  });
  const phrases = createPhraseStore({ collection, now: () => time });
  const quota = freeQuota();
  const start = fetchRequest => createVoiceService({ apiKey: "k", quota, phrases, fetchRequest });

  const broken = slowReply();
  const first = start(async () => broken.response);
  const line = first.phrase("lead-1");
  await tick();
  broken.send("half");
  await line;
  broken.fail();
  await assert.rejects(heard(await line));
  assert.equal(rows.size, 0);

  const again = await start(async () => audio()).phrase("lead-1");
  assert.equal(await again.finished, true);
  await tick();
  assert.equal(rows.size, 1);
  const charged = quota.counted.length;
  const restarted = start(async () => { throw new Error("must not be asked"); });
  assert.equal(await heard(await restarted.phrase("lead-1")), "mp3-bytes");
  assert.equal(quota.counted.length, charged);

  time += KEEP_MS;
  assert.equal(await heard(await start(async () => audio("new")).phrase("lead-1")), "new");
});

test("nothing is spoken when the database cannot count it", async () => {
  for (const collection of [async () => null, async () => { throw new Error("database unavailable"); }]) {
    let calls = 0;
    const service = createVoiceService({ apiKey: "k", quota: createVoiceQuota({ collection }), fetchRequest: async () => { calls++; return audio(); } });
    await assert.rejects(service.words(owner, "Hello."), { status: "unavailable" });
    assert.equal(calls, 0);
  }
});

test("without a key, answers are sent as before", () => {
  const res = { json: () => {} };
  const { json } = res;
  let passed = false;
  voiceTickets({ voice: {}, limitSecret: "s".repeat(64) })({}, res, () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(res.json, json);
});
