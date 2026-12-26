import { createHash, createHmac } from "node:crypto";
import express from "express";
import { UserModel } from "../models/user.js";
import { createVoiceService, SPEAK_URL } from "../controllers/voice-service.js";
import { consented, inAudience, switchedOn } from "../utils/ai-access.js";
import { AiFailure, sendFailure } from "../utils/ai-failure.js";
import { createStanding } from "../utils/fair-share.js";
import { createRateLimit } from "../utils/rate-limit.js";
import { verifySession } from "../utils/token-manager.js";
import { createVoiceQuota, DEFAULT_MONTHLY_CHARS, DEFAULT_USER_DAILY_CHARS } from "../utils/voice-quota.js";
import { answerSpeech, MAX_SPEECH_CHARS, PHRASES } from "../utils/voice-script.js";
import { createTickets } from "../utils/voice-ticket.js";

// Raise when what is sent changes; everyone is then asked again.
export const VOICE_CONSENT_VERSION = 1;
// Changes with the voice or the fixed lines, so browsers know when the ones they kept are old.
export const PHRASES_VERSION = createHash("sha256").update(JSON.stringify([SPEAK_URL, PHRASES])).digest("hex").slice(0, 16);

/** No key, or a limit that cannot be read, means there is no voice. */
export function readVoiceConfig(env = process.env) {
  const count = (value, fallback) => value === undefined || value === "" ? fallback : /^\d{1,9}$/.test(value) ? Number(value) : 0;
  const userDailyChars = count(env.NOTES_VOICE_DAILY_CHARS, DEFAULT_USER_DAILY_CHARS);
  const monthlyChars = count(env.NOTES_VOICE_MONTHLY_CHARS, DEFAULT_MONTHLY_CHARS);
  const apiKey = env.DEEPGRAM_API_KEY?.trim();
  return { apiKey: apiKey && userDailyChars && monthlyChars ? apiKey : undefined, userDailyChars, monthlyChars };
}

/** Adds to each answer the words that may be spoken, each with proof that they came from here. */
export function voiceTickets({ voice, limitSecret }) {
  const tickets = createTickets(limitSecret);
  let turn = 0;
  return (_req, res, next) => {
    if (!voice.apiKey) return next();
    const json = res.json.bind(res);
    res.json = body => {
      const owner = res.locals.jwtData?.id;
      if (res.statusCode !== 200 || body?.status !== "answered" || !owner) return json(body);
      const speech = answerSpeech(body, turn++).map(text => ({ text, ticket: tickets.issue(owner, text) }));
      return json({ ...body, speech });
    };
    return next();
  };
}

const onlyKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));

async function readVoiceUser(id) {
  try { return await UserModel.findById(id).select("aiConsent aiInvited voiceConsent").lean(); }
  catch { throw new AiFailure("unavailable"); }
}

const voiceOn = user => user?.voiceConsent?.version === VOICE_CONSENT_VERSION;

export function createVoiceRouter({ voice, ai = {}, limitSecret, ownerId, rateLimit = 60 }) {
  const { config = { enabled: false, audience: "off" }, adapter, log = entry => console.info(JSON.stringify(entry)) } = ai;
  const service = voice.apiKey ? createVoiceService({ ...voice, quota: createVoiceQuota({ ...voice, standing: createStanding({ config, ownerId }) }) }) : null;
  const tickets = createTickets(limitSecret);
  const router = express.Router();
  const json = express.json({ limit: "4kb" });

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(verifySession);
  // Outcome and time only: never the words.
  router.use((req, res, next) => {
    const started = Date.now();
    res.once("finish", () => {
      if (req.method !== "POST" || !req.route) return;
      log({
        route: "ai/voice/speak", status: res.statusCode, ms: Date.now() - started, firstMs: res.locals.firstSoundAt - started || undefined,
        user: createHmac("sha256", limitSecret).update(res.locals.jwtData.id).digest("hex").slice(0, 12),
      });
    });
    next();
  });

  const offered = (id, user) => Boolean(service) && Boolean(adapter) && inAudience(config, id, user);

  async function settings(res) {
    const { id } = res.locals.jwtData;
    const user = service ? await readVoiceUser(id) : null;
    return res.json({ available: offered(id, user), on: voiceOn(user), version: VOICE_CONSENT_VERSION,
      phrases: service ? PHRASES_VERSION : undefined });
  }

  router.get("/", (_req, res, next) => settings(res).catch(next));

  router.patch("/", json, async (req, res, next) => {
    try {
      const { on, version } = req.body ?? {};
      if (!onlyKeys(req.body, ["on", "version"]) || typeof on !== "boolean" || !Number.isSafeInteger(version)) {
        throw new AiFailure("invalid-input");
      }
      const { id } = res.locals.jwtData;
      if (on) {
        // Turning off is always allowed; turning on needs the voice to be offered and today's terms.
        if (!service || !adapter || !switchedOn(config)) throw new AiFailure("off");
        if (!inAudience(config, id, await readVoiceUser(id))) throw new AiFailure("not-available");
        if (version !== VOICE_CONSENT_VERSION) throw new AiFailure("old-version");
      }
      try {
        await UserModel.updateOne({ _id: id }, on
          ? { $set: { voiceConsent: { version, at: new Date() } } }
          : { $unset: { voiceConsent: 1 } });
      } catch { throw new AiFailure("unavailable"); }
      return await settings(res);
    } catch (error) { return next(error); }
  });

  const perMinute = createRateLimit({
    name: "voice", windows: [{ limit: rateLimit, windowMs: 60 * 1000 }], secret: limitSecret,
    keyOf: (_req, res) => res.locals.jwtData.id.toLowerCase(),
    message: "Too many requests. Please wait and try again.", code: "too-many",
  });

  // The same order as the other AI routes, and Ask must be on: there is nothing else to read out.
  async function allow(_req, res, next) {
    try {
      if (!service || !adapter || !switchedOn(config)) throw new AiFailure("off");
      const { id } = res.locals.jwtData;
      const user = await readVoiceUser(id);
      if (!inAudience(config, id, user)) throw new AiFailure("not-available");
      if (!consented(user, "ask") || !voiceOn(user)) throw new AiFailure("consent-needed");
      return next();
    } catch (error) { return next(error); }
  }

  router.post("/speak", perMinute, allow, json, async (req, res, next) => {
    try {
      const owner = res.locals.jwtData.id.toLowerCase();
      const { phrase, text, ticket } = req.body ?? {};
      let sound;
      if (onlyKeys(req.body, ["phrase"]) && typeof phrase === "string") {
        sound = await service.phrase(phrase);
      } else {
        if (!onlyKeys(req.body, ["text", "ticket"]) || typeof text !== "string" || !text
            || text.length > MAX_SPEECH_CHARS || !tickets.valid(owner, text, ticket)) throw new AiFailure("invalid-input");
        // Nobody is left to hear it once the connection closes. The charge stays.
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        sound = await service.words(owner, text, gone.signal);
      }
      res.locals.firstSoundAt = Date.now();
      res.type("audio/mpeg");
      // Sent on as it arrives. What waits for a slow reader is at most one clip, which has a size limit.
      for await (const chunk of sound) {
        if (res.destroyed) return undefined;
        res.write(chunk);
      }
      return res.end();
    } catch (error) {
      // Too late for a refusal: a cut connection tells the browser that the sound is not complete.
      if (res.headersSent) return res.destroy();
      return next(error);
    }
  });

  router.use((error, _req, res, _next) => {
    const failure = error instanceof AiFailure ? error
      : new AiFailure(error.type === "entity.too.large" ? "too-large"
        : error.type === "entity.parse.failed" ? "invalid-input" : "unavailable");
    return sendFailure(res, failure);
  });

  return router;
}
