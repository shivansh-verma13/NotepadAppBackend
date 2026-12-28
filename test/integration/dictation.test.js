import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { UserModel } from "../../models/user.js";
import { DEFAULT_MODEL, ProviderRejected, SPEECH_MODEL } from "../../controllers/workers-ai.js";
import { wav } from "../fixtures/wav.js";
import { PLACES, startAtNewLimitWindow, startWorld } from "./helpers.js";

test("real local MongoDB: dictation consent, sound checks, limits, refunds and logs with a fake model", { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { start } = await startWorld(t, PLACES[1][1]);
  const config = { enabled: true, audience: "all", dailyNeurons: 9000, textModel: DEFAULT_MODEL, visionModel: DEFAULT_MODEL, askStyle: "checked" };
  const seen = [];
  const logs = [];
  let answer = async () => "call the movers";
  const adapter = { async run(input) {
    seen.push(input);
    return { text: await answer(), usage: { seconds: input.seconds } };
  } };
  const ai = { config, adapter, rateLimit: 1000, dictateRateLimit: 1000, log: entry => logs.push(entry) };
  const { call, register, port, headers } = await start({ ai });
  const people = [];
  for (const name of ["dictate-a", "dictate-b", "dictate-c", "dictate-d"]) people.push(await register(name));
  const [a] = people;

  const consent = (who, on) => call("/ai/settings", { method: "PATCH", body: { feature: "dictate", on, version: 1 }, cookie: who.cookie });
  const send = (who, raw = wav(30), type = "audio/wav") => call("/ai/dictate", { method: "POST", raw, type, cookie: who.cookie });
  const refused = async (result, code, status) => assert.deepEqual([(await result).status, (await result).body.status], [code, status]);
  const usage = UserModel.db.db.collection("ai_usage");
  const total = async () => (await usage.findOne({ _id: /^g:/ }))?.dictate ?? 0;

  const first = await call("/ai/settings", { cookie: a.cookie });
  assert.deepEqual(first.body.features.dictate, { on: false, version: 1, used: 0, limit: 20 });
  await refused(send(a), 403, "consent-needed");
  for (const who of people) assert.equal((await consent(who, true)).status, 200);

  const heard = await send(a);
  assert.deepEqual([heard.status, heard.body], [200, { status: "heard", text: "call the movers", used: 1, limit: 20 }]);
  assert.equal(heard.headers.get("cache-control"), "no-store");
  assert.equal(seen[0].model, SPEECH_MODEL);
  assert.equal(seen[0].seconds, 30);
  // Half a minute at 46.63 a minute, rounded up.
  assert.equal(await total(), 24);
  // A short piece is charged for its own length.
  await send(a, wav(2));
  assert.equal(await total(), 26);

  await refused(send(a, wav(1), "audio/webm"), 415, "wrong-type");
  await refused(send(a, Buffer.from("words")), 415, "wrong-type");
  await refused(send(a, wav(31)), 413, "too-large");
  assert.equal(await total(), 26);

  // A refusal by the processor is free and gives the piece back.
  answer = async () => { throw new ProviderRejected(); };
  await refused(send(a), 502, "unusable");
  assert.equal(await total(), 26);
  assert.equal((await call("/ai/settings", { cookie: a.cookie })).body.features.dictate.used, 2);

  // Signed out is refused before any sound arrives.
  const early = await new Promise((resolve, reject) => {
    const pending = request({ host: "127.0.0.1", port, method: "POST", path: "/notepad/ai/dictate", headers: { ...headers(undefined, "audio/wav"), "Content-Length": 900000 } }, response => {
      resolve(response.statusCode);
      pending.destroy();
    });
    pending.on("error", reject);
    pending.flushHeaders();
  });
  assert.equal(early, 401);

  // Three recordings at once for the whole server, and one for each person.
  const stalled = who => {
    const pending = request({ host: "127.0.0.1", port, method: "POST", path: "/notepad/ai/dictate", headers: { ...headers(who.cookie, "audio/wav"), "Content-Length": 960044 } });
    pending.on("error", () => {});
    pending.flushHeaders();
    return pending;
  };
  answer = async () => "words";
  const open = people.slice(0, 3).map(stalled);
  await new Promise(resolve => setTimeout(resolve, 500));
  await refused(send(a), 429, "busy");
  await refused(send(people[3]), 503, "overloaded");
  open.forEach(pending => pending.destroy());
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await send(people[3])).status, 200);

  // The daily count of pieces.
  await usage.updateOne({ _id: new RegExp(`^u:${String((await UserModel.findOne({ username: a.username }))._id)}`) }, { $set: { dictate: 20 } });
  await refused(send(a), 429, "used-up");

  assert.ok(logs.length > 3);
  for (const entry of logs) assert.deepEqual(Object.keys(entry), ["route", "status", "ms", "neurons", "user"]);
  assert.doesNotMatch(JSON.stringify(logs), /movers|words|RIFF/);
  await consent(a, false);
  await refused(send(a), 403, "consent-needed");
});
