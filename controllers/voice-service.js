import { AiFailure } from "../utils/ai-failure.js";
import { PHRASES } from "../utils/voice-script.js";

// Every request opts out of the provider's model improvement programme.
export const SPEAK_URL = "https://api.deepgram.com/v2/speak?model=flux-colin-en&encoding=mp3&mip_opt_out=true";
export const MAX_AUDIO_BYTES = 1024 * 1024;
// A sentence takes about as long to make as to play, and more when the provider is busy.
export const TIMEOUT_MS = 20000;
const MAX_AT_ONCE = 6;
const MAX_PER_PERSON = 3;

async function readAudio(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limit) throw new AiFailure("unusable");
    chunks.push(chunk);
  }
  if (!size) throw new AiFailure("unusable");
  return Buffer.concat(chunks);
}

/** Turns words into speech, within the limits. The key is sent to the provider and nowhere else. */
export function createVoiceService({ apiKey, quota, fetchRequest = fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_AUDIO_BYTES }) {
  const cache = new Map();
  const busy = new Map();
  let atOnce = 0;

  async function synthesise(owner, text) {
    const refund = await quota.reserve(owner, text.length);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchRequest(SPEAK_URL, {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: `Token ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        // A refusal costs nothing. Anything else may have done the work, so keep the charge.
        await refund();
        void response.body?.cancel().catch(() => {});
        console.warn(`Voice request refused with status ${response.status}`);
        throw new AiFailure("unavailable");
      }
      if (!response.headers.get("content-type")?.startsWith("audio/")) throw new AiFailure("unusable");
      return await readAudio(response, maxBytes);
    } catch (error) {
      if (error instanceof AiFailure) throw error;
      throw new AiFailure(signal.aborted ? "timeout" : "unavailable");
    }
  }

  return {
    /** A fixed line, made once per server start and then free. */
    phrase(id) {
      if (!Object.hasOwn(PHRASES, id)) return Promise.reject(new AiFailure("invalid-input"));
      let audio = cache.get(id);
      if (!audio) {
        audio = synthesise(null, PHRASES[id]);
        cache.set(id, audio);
        audio.catch(() => cache.delete(id));
      }
      return audio;
    },
    /** Words the caller has already proved this server wrote for this person. */
    async words(owner, text) {
      const mine = busy.get(owner) ?? 0;
      if (atOnce >= MAX_AT_ONCE || mine >= MAX_PER_PERSON) throw new AiFailure("busy");
      atOnce++;
      busy.set(owner, mine + 1);
      try {
        return await synthesise(owner, text);
      } finally {
        atOnce--;
        const left = busy.get(owner) - 1;
        if (left) busy.set(owner, left);
        else busy.delete(owner);
      }
    },
  };
}
