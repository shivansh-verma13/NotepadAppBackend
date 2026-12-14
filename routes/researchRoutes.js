import { randomBytes } from "node:crypto";
import express from "express";
import { createResearchService, RESEARCH_PREVIEW_LIFETIME_MS } from "../controllers/research-service.js";
import { verifySession } from "../utils/token-manager.js";

const ID_PATTERN = /^[a-zA-Z0-9_-]{43}$/;
const MAX_ACTIVE = 16;
const MAX_PREVIEWS = 32;
const MAX_OWNER_PREVIEWS = 2;

const HTTP_STATUS = {
  "invalid-input": 400,
  "consent-required": 400,
  "unauthenticated": 401,
  "source-unavailable": 404,
  "source-changed": 409,
  "preview-expired": 410,
  "preview-limit": 429,
  "budget-unavailable": 429,
  "cancelled": 503,
  "disabled": 503,
  "unavailable": 503,
  "invalid-response": 502,
  "timeout": 504,
};

function sendStatus(res, status) {
  return res.status(HTTP_STATUS[status]).json({ status });
}

function hasOnlyKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function createResearchRouter(fixtureOptions) {
  const service = createResearchService(fixtureOptions);
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use(verifySession);
  router.use((_req, res, next) => {
    if (!service.availableFor(res.locals.jwtData.id.toLowerCase())) return sendStatus(res, "disabled");
    next();
  });

  const previews = new Map();
  const activeOwners = new Set();

  function discard(id) {
    const preview = previews.get(id);
    if (!preview) return;
    clearTimeout(preview.timer);
    previews.delete(id);
  }

  function atPreviewLimit(owner) {
    return previews.size >= MAX_PREVIEWS
      || [...previews.values()].filter(preview => preview.owner === owner).length >= MAX_OWNER_PREVIEWS;
  }

  function handle(operation) {
    return async (req, res) => {
      const owner = res.locals.jwtData.id.toLowerCase();
      const signal = new AbortController();
      const cancel = () => signal.abort();
      res.once("close", cancel);
      if (res.destroyed) cancel();
      try {
        if (!signal.signal.aborted) await operation(req, res, owner, signal.signal);
      } catch {
        if (!res.destroyed && !res.headersSent) sendStatus(res, "unavailable");
      } finally {
        res.removeListener("close", cancel);
      }
    };
  }

  async function run(owner, res, operation) {
    if (activeOwners.has(owner) || activeOwners.size >= MAX_ACTIVE) {
      return sendStatus(res, "budget-unavailable");
    }
    activeOwners.add(owner);
    try {
      return await operation();
    } finally {
      activeOwners.delete(owner);
    }
  }

  router.get("/capabilities", (_req, res) => {
    const capabilities = { available: true, synthetic: service.synthetic };
    if (service.supportsSummary) capabilities.summary = true;
    return res.json(capabilities);
  });

  router.post("/preview", handle(async (req, res, owner, signal) => {
    const { body } = req;
    const shape = body?.intent === "summary" ? ["question", "selections", "intent"] : ["question", "selections"];
    if (!hasOnlyKeys(body, shape) || !Array.isArray(body.selections)
        || body.selections.length < 1 || body.selections.length > 5
        || !body.selections.every(selection => hasOnlyKeys(selection, ["noteId", "revision", "start", "end"]))) {
      return sendStatus(res, "invalid-input");
    }
    if (atPreviewLimit(owner)) return sendStatus(res, "preview-limit");
    return run(owner, res, async () => {
      const result = await service.preview(owner, body, { signal });
      if (signal.aborted) return;
      if (result.status !== "preview") return sendStatus(res, result.status);
      if (atPreviewLimit(owner)) return sendStatus(res, "preview-limit");
      const previewId = randomBytes(32).toString("base64url");
      const timer = setTimeout(() => discard(previewId), RESEARCH_PREVIEW_LIFETIME_MS).unref();
      previews.set(previewId, { owner, confirm: result.confirm, timer });
      const payload = { status: "preview", synthetic: service.synthetic, display: result.display, previewId };
      if (result.intent) payload.intent = result.intent;
      return res.json(payload);
    });
  }));

  router.post("/confirm", handle(async (req, res, owner, signal) => {
    const { body } = req;
    if (!hasOnlyKeys(body, ["previewId", "explicitConsent"]) || typeof body.previewId !== "string"
        || !ID_PATTERN.test(body.previewId)) return sendStatus(res, "invalid-input");
    if (body.explicitConsent !== true) return sendStatus(res, "consent-required");

    const preview = previews.get(body.previewId);
    if (!preview || preview.owner !== owner) return sendStatus(res, "preview-expired");
    return run(owner, res, async () => {
      discard(body.previewId);
      const result = await preview.confirm(owner, { explicitConsent: true, signal });
      if (signal.aborted) return;
      if (result.status === "answered" || result.status === "abstained") return res.json(result);
      return sendStatus(res, result.status);
    });
  }));

  return router;
}
