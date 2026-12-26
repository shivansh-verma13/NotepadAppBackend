import test from "node:test";
import assert from "node:assert/strict";
import { MAX_AUDIO_BYTES, transcribe, wavSeconds } from "../controllers/dictation-service.js";
import { createWorkersAI, neuronsFor, SPEECH_MODEL } from "../controllers/workers-ai.js";
import { RESERVED_NEURONS } from "../controllers/ai-meter.js";
import { wav } from "./fixtures/wav.js";

test("only a plain 16 kHz one-channel WAV of at most 30 seconds is accepted", () => {
  assert.equal(wavSeconds(wav(2)), 2);
  assert.equal(wavSeconds(wav(30)), 30);
  assert.equal(wav(30).length, MAX_AUDIO_BYTES);
  assert.equal(wavSeconds(wav(31)), null);
  assert.equal(wavSeconds(wav(0)), null);
  assert.equal(wavSeconds(Buffer.from("not a recording at all, only words, long enough to hold a header")), null);
  // A header that claims another rate, format or length would hide how long the sound is.
  for (const [at, value] of [[20, 85], [22, 2], [24, 8000], [28, 1000], [34, 8], [40, 10], [4, 10]]) {
    const changed = wav(1);
    if ([20, 22, 34].includes(at)) changed.writeUInt16LE(value, at);
    else changed.writeUInt32LE(value, at);
    assert.equal(wavSeconds(changed), null, `byte ${at}`);
  }
});

test("the longest piece fits what is claimed before the call", () => {
  assert.ok(Math.ceil(neuronsFor(SPEECH_MODEL, { seconds: 30 })) <= RESERVED_NEURONS.dictate);
  assert.equal(neuronsFor(SPEECH_MODEL, null), null);
});

test("the adapter sends the sound as base64 and reads the words, priced by the measured length", async () => {
  const requests = [];
  const adapter = createWorkersAI({ account: "a".repeat(32), token: "fictional", fetchRequest: async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ success: true, result: { text: " Call  the movers. ", word_count: 3 } });
  } });
  const audio = wav(1);
  const reply = await adapter.run({ model: SPEECH_MODEL, audio, seconds: 1 });
  assert.deepEqual(reply, { text: " Call  the movers. ", usage: { seconds: 1 } });
  assert.ok(requests[0].url.endsWith(`/ai/run/${SPEECH_MODEL}`));
  assert.deepEqual(requests[0].body, { audio: audio.toString("base64"), task: "transcribe", vad_filter: true, condition_on_previous_text: false });
  assert.deepEqual(await transcribe({ audio, seconds: 1, meter: { call: async () => reply.text }, model: SPEECH_MODEL }),
    { status: "heard", text: "Call the movers." });
});
