import { createHmac } from "node:crypto";
import express from "express";
import { UserModel } from "../models/user.js";
import { verifySession } from "../utils/token-manager.js";
import { createRateLimit } from "../utils/rate-limit.js";
import { AiFailure, overloaded, RETRY_MS, sendFailure } from "../utils/ai-failure.js";
import { createQuota, USER_LIMITS } from "../utils/ai-quota.js";
import { createStanding } from "../utils/fair-share.js";
import { allowAI, consented, CONSENT_VERSIONS, FEATURES, inAudience, readAiUser, switchedOn } from "../utils/ai-access.js";
import { createMeter } from "../controllers/ai-meter.js";
import { askNotes } from "../controllers/ask-service.js";
import { tidyText } from "../controllers/tidy-service.js";
import { isJpeg, MAX_PHOTO_BYTES, readPhoto } from "../controllers/photo-service.js";
import { MAX_AUDIO_BYTES, transcribe, wavSeconds } from "../controllers/dictation-service.js";
import { SPEECH_MODEL } from "../controllers/workers-ai.js";
import { createNoteStore } from "../controllers/note-store.js";
import { createWorkQueue, QueueBusy } from "../utils/work-queue.js";

const onlyKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const text = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;

const NOTE_READ_MS = 10000;
// Recordings being received or written out at once. This server has little memory to spare.
const MAX_UPLOADS = 3;

export function createAiRouter({ config = { enabled: false, audience: "off" }, adapter, quota, limitSecret, ownerId,
  rateLimit = 6, dictateRateLimit = 12, timeoutMs, log = entry => console.info(JSON.stringify(entry)) } = {}) {
  quota ??= createQuota({ cap: config.dailyNeurons, standing: createStanding({ config, ownerId }) });
  // Searching a full library takes this host several seconds and tens of megabytes: one at a time.
  // Most take a moment, and one that waits holds no notes, so the line is long but the wait is short.
  const searches = createWorkQueue({ active: 1, waiting: 40, maxWaitMs: 20000 });
  const asking = new Set();
  const uploading = new Set();
  const router = express.Router();
  const json = limit => express.json({ limit });

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(verifySession);
  // Route, outcome, time and cost only: never questions, notes, words or photos.
  router.use((req, res, next) => {
    const started = Date.now();
    res.once("finish", () => {
      if (req.method !== "POST" || !req.route) return;
      log({
        route: `ai${req.route.path}`, status: res.statusCode, ms: Date.now() - started, neurons: res.locals.neurons ?? 0,
        user: createHmac("sha256", limitSecret).update(res.locals.jwtData.id).digest("hex").slice(0, 12),
      });
    });
    next();
  });

  const perMinute = createRateLimit({
    name: "ai", windows: [{ limit: rateLimit, windowMs: 60 * 1000 }], secret: limitSecret,
    keyOf: (_req, res) => res.locals.jwtData.id.toLowerCase(),
    message: "Too many requests. Please wait and try again.", code: "too-many",
  });
  const gate = (feature, limit = perMinute) => [limit, allowAI(feature, { config, adapter, quota })];

  async function settings(res) {
    const { id } = res.locals.jwtData;
    const user = await readAiUser(id);
    const used = await quota.usage(id.toLowerCase());
    return res.json({
      available: Boolean(adapter) && inAudience(config, id, user),
      features: Object.fromEntries(FEATURES.map(feature => [feature, {
        on: consented(user, feature), version: CONSENT_VERSIONS[feature],
        used: used[feature], limit: USER_LIMITS[feature],
      }])),
      resetsAt: quota.resetsAt(),
    });
  }

  router.get("/settings", (_req, res, next) => settings(res).catch(next));

  router.patch("/settings", json("2kb"), async (req, res, next) => {
    try {
      const { feature, on, version } = req.body ?? {};
      if (!onlyKeys(req.body, ["feature", "on", "version"]) || !FEATURES.includes(feature)
          || typeof on !== "boolean" || !Number.isSafeInteger(version)) throw new AiFailure("invalid-input");
      const { id } = res.locals.jwtData;
      if (on) {
        // Turning off is always allowed; turning on needs today's terms.
        if (!switchedOn(config) || !adapter) throw new AiFailure("off");
        if (!inAudience(config, id, await readAiUser(id))) throw new AiFailure("not-available");
        if (version !== CONSENT_VERSIONS[feature]) throw new AiFailure("old-version");
      }
      try {
        await UserModel.updateOne({ _id: id }, on
          ? { $set: { [`aiConsent.${feature}`]: { version, at: new Date() } } }
          : { $unset: { [`aiConsent.${feature}`]: 1 } });
      } catch { throw new AiFailure("unavailable"); }
      return await settings(res);
    } catch (error) { return next(error); }
  });

  // Record the true cost and release the claim before replying, so the next request is not refused as busy.
  const run = (feature, operation) => async (req, res, next) => {
    const owner = res.locals.jwtData.id.toLowerCase();
    const meter = createMeter({ adapter, quota, owner, feature, timeoutMs });
    let result;
    let failure;
    try { result = await operation(req, meter, owner, res.locals.aiUsed); }
    catch (error) { failure = error; }
    res.locals.neurons = meter.neurons;
    await meter.settle({ failed: Boolean(failure) });
    return failure ? next(failure) : res.json(result);
  };

  router.post("/ask", ...gate("ask"), json("8kb"), run("ask", async (req, meter, owner, usedBefore) => {
    const { question, previousQuestion } = req.body ?? {};
    if (!onlyKeys(req.body, ["question", "previousQuestion"]) || !text(question, 500)
        || (previousQuestion !== undefined && !text(previousQuestion, 500))) throw new AiFailure("invalid-input");
    // The daily count locks an account only from its first model call. Reading the notes comes before that.
    if (asking.has(owner)) throw new AiFailure("busy", { resetsAt: new Date(Date.now() + RETRY_MS).toISOString() });
    asking.add(owner);
    try { return await ask(owner, { question, previousQuestion }, meter, usedBefore); }
    finally { asking.delete(owner); }
  }));

  async function ask(owner, { question, previousQuestion }, meter, usedBefore) {
    const result = await askNotes({
      question: question.trim(), previousQuestion: previousQuestion?.trim(), meter,
      model: config.textModel, style: config.askStyle,
      inTurn: (search, options) => searches.run(owner, search, options),
      loadNotes: async ids => {
        let timer;
        try {
          // A read that never returns must not hold the one search turn for everyone.
          return await Promise.race([
            createNoteStore().list(owner, { lean: true, ids, fields: { title: 1, content: 1, revision: 1 } }),
            new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("slow read")), NOTE_READ_MS); }),
          ]) ?? [];
        } catch { throw new AiFailure("unavailable"); }
        finally { clearTimeout(timer); }
      },
    });
    return { ...result, used: meter.claim?.used ?? usedBefore, limit: USER_LIMITS.ask };
  }

  router.post("/tidy", ...gate("tidy"), json("40kb"), run("tidy", async (req, meter) => {
    if (!onlyKeys(req.body, ["text"]) || !text(req.body.text, 6000)) throw new AiFailure("invalid-input");
    return tidyText({ text: req.body.text, meter, model: config.textModel });
  }));

  const jpegOnly = (req, _res, next) => next(req.is("image/jpeg") ? undefined : new AiFailure("wrong-type"));
  router.post("/photo", ...gate("photo"), jpegOnly,
    express.raw({ type: "image/jpeg", limit: MAX_PHOTO_BYTES, inflate: false }),
    run("photo", async (req, meter) => {
      if (!isJpeg(req.body)) throw new AiFailure("wrong-type");
      return readPhoto({ image: req.body, meter, model: config.visionModel });
    }));

  // A spoken note arrives in pieces, one after another, so it has a limit of its own.
  const piecesPerMinute = createRateLimit({
    name: "ai-dictate", windows: [{ limit: dictateRateLimit, windowMs: 60 * 1000 }], secret: limitSecret,
    keyOf: (_req, res) => res.locals.jwtData.id.toLowerCase(),
    message: "Too many requests. Please wait and try again.", code: "too-many",
  });
  const wrongSound = () => new AiFailure("wrong-type", { message: "Send a WAV recording." });
  const wavOnly = (req, _res, next) => next(req.is("audio/wav") ? undefined : wrongSound());
  // Claimed before the body is read: one recording per person, and a few for this server.
  const takeUpload = (_req, res, next) => {
    // Nobody is waiting, and a closed reply would never give the place back.
    if (res.destroyed) return undefined;
    const owner = res.locals.jwtData.id.toLowerCase();
    if (uploading.has(owner)) return next(new AiFailure("busy", { resetsAt: new Date(Date.now() + RETRY_MS).toISOString() }));
    if (uploading.size >= MAX_UPLOADS) return next(overloaded());
    uploading.add(owner);
    res.once("close", () => uploading.delete(owner));
    return next();
  };
  router.post("/dictate", ...gate("dictate", piecesPerMinute), wavOnly, takeUpload,
    express.raw({ type: "audio/wav", limit: MAX_AUDIO_BYTES, inflate: false }),
    run("dictate", async (req, meter, _owner, usedBefore) => {
      const seconds = wavSeconds(req.body);
      if (seconds === null) throw wrongSound();
      const result = await transcribe({ audio: req.body, seconds, meter, model: SPEECH_MODEL });
      return { ...result, used: meter.claim?.used ?? usedBefore, limit: USER_LIMITS.dictate };
    }));

  router.use((error, _req, res, _next) => {
    const failure = error instanceof AiFailure ? error
      : error instanceof QueueBusy ? overloaded()
      : new AiFailure(error.type === "entity.too.large" ? "too-large"
        : error.type === "encoding.unsupported" ? "wrong-type"
          : error.type === "entity.parse.failed" ? "invalid-input" : "unavailable");
    return sendFailure(res, failure);
  });

  return router;
}
