import { AiFailure } from "../utils/ai-failure.js";
import { createPhraseStore } from "../utils/voice-phrases.js";
import { PHRASES } from "../utils/voice-script.js";

// Every request opts out of the provider's model improvement programme.
export const SPEAK_URL = "https://api.deepgram.com/v2/speak?model=flux-colin-en&encoding=mp3&mip_opt_out=true";
export const MAX_AUDIO_BYTES = 1024 * 1024;
// How long to wait for the first sound. All of it may take twice as long: a sentence takes
// about as long to make as to play, and more when the provider is busy.
export const TIMEOUT_MS = 20000;
const MAX_AT_ONCE = 6;
const MAX_PER_PERSON = 3;

/** Sound that may still be arriving. Any number can read it, each from its start. */
function createSound() {
  const chunks = [];
  let ended = false;
  let failure;
  let tell;
  let changed;
  const renew = () => { changed = new Promise(resolve => { tell = resolve; }); };
  const step = () => {
    const told = tell;
    renew();
    told();
  };
  renew();
  return {
    add(chunk) {
      chunks.push(chunk);
      step();
    },
    end(error) {
      ended = true;
      failure = error;
      step();
    },
    whole: () => Buffer.concat(chunks),
    async *[Symbol.asyncIterator]() {
      for (let at = 0; ;) {
        if (at < chunks.length) yield chunks[at++];
        else if (failure) throw failure;
        else if (ended) return;
        else await changed;
      }
    },
  };
}

/** Turns words into speech, within the limits. The key is sent to the provider and nowhere else. */
export function createVoiceService({ apiKey, quota, fetchRequest = fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_AUDIO_BYTES, phrases = createPhraseStore() }) {
  const cache = new Map();
  const busy = new Map();
  let atOnce = 0;

  /**
   * Resolves with the first of the sound, so a request that gives none is still refused properly.
   * `finished` resolves, to whether all of it came, when nothing more is on its way.
   */
  async function synthesise(owner, text, gone) {
    const refund = await quota.reserve(owner, text.length);
    const slow = new AbortController();
    const signal = gone ? AbortSignal.any([slow.signal, gone]) : slow.signal;
    const late = () => slow.abort();
    let timer = setTimeout(late, timeoutMs);
    const asFailure = error => error instanceof AiFailure ? error : new AiFailure(slow.signal.aborted ? "timeout" : "unavailable");
    let response;
    try {
      response = await fetchRequest(SPEAK_URL, {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: `Token ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        // A refusal costs nothing. Anything else may have done the work, so keep the charge.
        await refund();
        console.warn(`Voice request refused with status ${response.status}`);
        throw new AiFailure("unavailable");
      }
      if (!response.headers.get("content-type")?.startsWith("audio/")) throw new AiFailure("unusable");
    } catch (error) {
      clearTimeout(timer);
      void response?.body?.cancel().catch(() => {});
      throw asFailure(error);
    }

    const sound = createSound();
    // Read as fast as it is made, whoever is listening, so a slow listener never holds a place.
    sound.finished = (async () => {
      let size = 0;
      try {
        for await (const chunk of response.body ?? []) {
          if (!chunk.length) continue;
          if (!size) {
            clearTimeout(timer);
            timer = setTimeout(late, timeoutMs);
          }
          size += chunk.length;
          if (size > maxBytes) throw new AiFailure("unusable");
          sound.add(chunk);
        }
        if (!size) throw new AiFailure("unusable");
        sound.end();
        return true;
      } catch (error) {
        sound.end(asFailure(error));
        return false;
      } finally { clearTimeout(timer); }
    })();
    for await (const _first of sound) break;
    return sound;
  }

  async function makePhrase(id) {
    const text = PHRASES[id];
    const kept = await phrases.load(SPEAK_URL, text);
    if (kept) {
      const sound = createSound();
      sound.add(kept);
      sound.end();
      return sound;
    }
    const sound = await synthesise(null, text);
    void sound.finished.then(complete => complete ? phrases.save(SPEAK_URL, text, sound.whole()) : cache.delete(id));
    return sound;
  }

  return {
    /** A fixed line, made once and then free. */
    phrase(id) {
      if (!Object.hasOwn(PHRASES, id)) return Promise.reject(new AiFailure("invalid-input"));
      let sound = cache.get(id);
      if (!sound) {
        sound = makePhrase(id);
        cache.set(id, sound);
        sound.catch(() => cache.delete(id));
      }
      return sound;
    },
    /** Words the caller has already proved this server wrote for this person. Stops when `gone` does. */
    async words(owner, text, gone) {
      const mine = busy.get(owner) ?? 0;
      if (atOnce >= MAX_AT_ONCE || mine >= MAX_PER_PERSON) throw new AiFailure("busy");
      atOnce++;
      busy.set(owner, mine + 1);
      const release = () => {
        atOnce--;
        const left = busy.get(owner) - 1;
        if (left) busy.set(owner, left);
        else busy.delete(owner);
      };
      try {
        const sound = await synthesise(owner, text, gone);
        void sound.finished.then(release);
        return sound;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
