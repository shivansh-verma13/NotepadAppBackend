import { UserModel } from "../models/user.js";
import { AiFailure } from "./ai-failure.js";
import { DEFAULT_DAILY_NEURONS, MAX_DAILY_NEURONS, USER_LIMITS } from "./ai-quota.js";
import { usedUp } from "./fair-share.js";
import { DEFAULT_MODEL, TEXT_MODELS, VISION_MODELS } from "../controllers/workers-ai.js";

export const FEATURES = Object.freeze(["ask", "photo", "tidy", "dictate"]);
// Raise a version when what is sent changes; everyone is then asked again.
export const CONSENT_VERSIONS = Object.freeze({ ask: 1, photo: 1, tidy: 1, dictate: 1 });
const audiences = ["off", "owner", "invited", "all"];

export function readAiConfig(env = process.env) {
  const audience = env.NOTES_AI_AUDIENCE === undefined ? "owner"
    : audiences.includes(env.NOTES_AI_AUDIENCE) ? env.NOTES_AI_AUDIENCE : "off";
  const rawCap = env.NOTES_AI_DAILY_NEURONS;
  const dailyNeurons = rawCap === undefined ? DEFAULT_DAILY_NEURONS
    : /^[1-9]\d{0,4}$/.test(rawCap) && Number(rawCap) <= MAX_DAILY_NEURONS ? Number(rawCap) : null;
  const textModel = env.NOTES_AI_TEXT_MODEL || DEFAULT_MODEL;
  const visionModel = env.NOTES_AI_VISION_MODEL || DEFAULT_MODEL;
  const account = env.NOTES_AI_CLOUDFLARE_ACCOUNT_ID;
  const token = env.NOTES_AI_CLOUDFLARE_TOKEN;
  const enabled = env.NOTES_AI_ENABLED === "true" && dailyNeurons !== null
    && Object.hasOwn(TEXT_MODELS, textModel) && Object.hasOwn(VISION_MODELS, visionModel)
    && /^[a-f0-9]{32}$/.test(account ?? "") && /^[\w-]{20,256}$/.test(token ?? "");
  const owner = env.NOTES_AI_OWNER_ID?.toLowerCase();
  return {
    enabled, audience, dailyNeurons: dailyNeurons ?? DEFAULT_DAILY_NEURONS, textModel, visionModel, account, token,
    ownerId: /^[a-f0-9]{24}$/.test(owner ?? "") ? owner : undefined,
    // Anything other than the default shows quotes only, which is the stricter choice.
    askStyle: [undefined, "checked"].includes(env.NOTES_AI_ASK_STYLE) ? "checked" : "quotes",
  };
}

// Resolve the configured owner username once, then enforce the immutable ID.
export async function loadAiConfig(env = process.env, users = UserModel) {
  const config = readAiConfig(env);
  const username = env.NOTES_AI_OWNER_USERNAME?.trim();
  if (!config.enabled || env.NOTES_AI_OWNER_ID || !username || username.length > 100) return config;
  try {
    const matches = await users.find({ username }, { _id: 1 }).limit(2).maxTimeMS(3000).lean();
    if (matches.length === 1) config.ownerId = String(matches[0]._id);
  } catch {
    console.warn("The AI owner could not be found");
  }
  return config;
}

export const switchedOn = config => Boolean(config?.enabled) && config.audience !== "off";

export function inAudience(config, userId, user) {
  if (!switchedOn(config) || !user) return false;
  if (config.audience === "all") return true;
  if (userId.toLowerCase() === config.ownerId) return true;
  return config.audience === "invited" && user.aiInvited === true;
}

export async function readAiUser(id) {
  try { return await UserModel.findById(id).select("aiConsent aiInvited").lean(); }
  catch { throw new AiFailure("unavailable"); }
}

export const consented = (user, feature) => user?.aiConsent?.[feature]?.version === CONSENT_VERSIONS[feature];

/** Refuses in order: switched off, wrong audience, no consent, nothing left today. */
export function allowAI(feature, { config, adapter, quota }) {
  return async (_req, res, next) => {
    try {
      if (!switchedOn(config) || !adapter) throw new AiFailure("off");
      const { id } = res.locals.jwtData;
      const user = await readAiUser(id);
      if (!inAudience(config, id, user)) throw new AiFailure("not-available");
      if (!consented(user, feature)) throw new AiFailure("consent-needed");
      const used = (await quota.usage(id.toLowerCase()))[feature];
      if (used >= USER_LIMITS[feature]) throw usedUp("you", quota.resetsAt());
      res.locals.aiUsed = used;
      return next();
    } catch (error) { return next(error); }
  };
}
