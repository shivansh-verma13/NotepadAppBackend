import express from "express";
import compression from "compression";
import cors from "cors";
import cookieParser from "cookie-parser";
import router from "./routes/index.js";
import { createEmailRecoveryRouter } from "./routes/emailRecoveryRoutes.js";
import { createResearchRouter } from "./routes/researchRoutes.js";
import { createAiRouter } from "./routes/aiRoutes.js";
import mongoose from "mongoose";
import { requestBoundary, WRITE_HEADER } from "./utils/request-boundary.js";
import { createRateLimit } from "./utils/rate-limit.js";
import { createAuthLimiter } from "./utils/auth-limiter.js";
import { proxyBoundary } from "./utils/proxy-boundary.js";
import { createTurnstile } from "./utils/turnstile.js";
import contactRoutes from "./routes/contactRoutes.js";
import { createContactAlert } from "./utils/contact-alert.js";
import { createVoiceRouter, readVoiceConfig, voiceTickets } from "./routes/voiceRoutes.js";
import { passwordsBusy, refuseWhenBusy } from "./utils/password.js";
import { signInGate } from "./utils/sign-in-gate.js";
import { QueueBusy } from "./utils/work-queue.js";

export function createApp(settings, { researchFixture, liveResearch, emailRecoveryFixture, publicNotesExport, ai, turnstileFetch, newAccountStore, voice = readVoiceConfig() } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.locals.cookieOptions = settings.cookieOptions;
  app.locals.maxAccounts = settings.maxAccounts;
  app.locals.ownerId = settings.ownerId;
  app.locals.reservedUsernames = settings.reservedUsernames;
  app.locals.contactAlert = createContactAlert({ settings });
  app.locals.maxLibraryChars = settings.maxLibraryChars;
  // Tests choose the place directly; servers take it from NOTES_NEW_ACCOUNT_STORE.
  app.locals.newAccountStore = newAccountStore ?? settings.newAccountStore;
  if (settings.turnstileSecret) {
    app.locals.turnstile = createTurnstile({ secret: settings.turnstileSecret, origins: settings.origins,
      limitSecret: settings.limitSecret, fetchRequest: turnstileFetch });
  }
  app.use((req, _res, next) => {
    // Password work is only started while the browser is still waiting for this request.
    req.notesArrivedAt = Date.now();
    next();
  });
  app.use(compression());
  // Express forgives a doubled slash when it enters a nested router but not when it matches a
  // full path, so "/notepad//user/login" would reach the route without its limits.
  app.use((req, res, next) => req.path.includes("//") ? res.status(404).json({ message: "Not found" }) : next());
  if (publicNotesExport) app.use(publicNotesExport.internal);
  app.use("/notepad", proxyBoundary(settings.proxySecret));
  app.use(requestBoundary(settings.origins));
  app.use(cors({
    origin: settings.origins, credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", WRITE_HEADER],
    exposedHeaders: ["Retry-After"],
  }));
  // A ceiling for one address over every route, kept in memory so it costs no database call.
  app.use("/notepad", createAuthLimiter({
    limit: settings.requestsPerMinute ?? 600, windowMs: 60 * 1000, onFull() {},
    message: "Too many requests. Please wait and try again.",
  }));
  if (settings.registrationPaused) {
    app.post("/notepad/user/register", (_req, res) =>
      res.status(503).json({ message: "Registration is temporarily unavailable." }));
  }
  const { limit = 20, windowMs, maxKeys, now } = settings.authLimit ?? {};
  const addressLimit = (name, count) => createRateLimit({
    name, windows: [{ limit: count, windowMs }], maxKeys, now, secret: settings.limitSecret,
    message: "Too many account attempts. Please try again later.",
  });
  // A request refused because password work is busy compared nothing, so it is not counted.
  const signInLimit = addressLimit("sign-in", limit);
  app.post("/notepad/user/login", express.json({ limit: "8kb" }), signInGate, signInLimit);
  app.post("/notepad/user/register", refuseWhenBusy, signInLimit);
  for (const name of ["recovery-code", "password-reset", "delete-account", "change-password"]) {
    app.post(`/notepad/user/${name}`, refuseWhenBusy, addressLimit(name, 8));
  }
  const userLimit = (name, windows) => createRateLimit({
    name, windows, secret: settings.limitSecret, keyOf: (_req, res) => res.locals.jwtData.id.toLowerCase(),
    message: "Too many requests. Please wait and try again.",
  });
  app.locals.signUpLimit = createRateLimit({
    name: "sign-up", windows: [{ limit: settings.signUpsPerDay, windowMs: 24 * 60 * 60 * 1000 }], maxKeys, now,
    secret: settings.limitSecret, message: "Too many sign-ups from this network. Please try again tomorrow.",
  });
  const dailyLimit = (name, limit, keyOf) => createRateLimit({
    name, windows: [{ limit, windowMs: 24 * 60 * 60 * 1000 }], maxKeys, now, keyOf, secret: settings.limitSecret,
    message: "Too many messages today. Please try again tomorrow.",
  });
  app.locals.contactLimit = dailyLimit("contact", 5);
  app.locals.contactDayLimit = dailyLimit("contact-all", 200, () => "all");
  app.locals.accountLimit = userLimit("account", [{ limit: 10, windowMs: 15 * 60 * 1000 }]);
  app.locals.noteLimits = {
    read: userLimit("notes-read", [{ limit: 60, windowMs: 60 * 1000 }]),
    load: userLimit("notes-load", [{ limit: 30, windowMs: 5 * 60 * 1000 }, { limit: 2000, windowMs: 24 * 60 * 60 * 1000 }]),
    write: userLimit("notes-write", [{ limit: 60, windowMs: 60 * 1000 }]),
  };
  app.use(cookieParser(settings.cookieSecret));
  // AI routes check the session, limits and consent before reading any body.
  // Spoken answers: the reply carries what may be said, and the voice route says only that.
  app.post("/notepad/ai/ask", voiceTickets({ voice, limitSecret: settings.limitSecret }));
  app.use("/notepad/ai/voice", createVoiceRouter({ voice, ai, limitSecret: settings.limitSecret, ownerId: settings.ownerId }));
  app.use("/notepad/ai", createAiRouter({ ...ai, limitSecret: settings.limitSecret, ownerId: settings.ownerId }));
  const noteBody = express.json({ limit: "256kb" });
  app.post("/notepad/notes/newNote", noteBody);
  app.patch("/notepad/notes/updateNote", noteBody);
  app.use(express.json({ limit: "128kb" }));
  app.use("/notepad/research", createResearchRouter(settings.production ? liveResearch : (researchFixture ?? liveResearch)));
  app.get("/health", (_req, res) => {
    const ready = mongoose.connection.readyState === 1;
    res.set("Cache-Control", "no-store");
    const commit = process.env.RENDER_GIT_COMMIT;
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "unavailable",
      ...(typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? { commit } : {}),
    });
  });
  const emailRecovery = createEmailRecoveryRouter(settings, settings.production ? undefined : emailRecoveryFixture);
  app.locals.emailRecoveryEnabled = emailRecovery.emailRecoveryEnabled;
  app.use("/notepad/user/email-recovery", emailRecovery);
  if (publicNotesExport) app.use("/notepad/notes-export", publicNotesExport.browser);
  app.use("/notepad/contact", contactRoutes);
  app.use("/notepad", router);
  app.use((error, _req, res, _next) => {
    if (error instanceof QueueBusy) return passwordsBusy(res);
    const status = error.type === "entity.too.large" ? 413 : error.type === "entity.parse.failed" ? 400 : 500;
    res.status(status).json({ message: status === 500 ? "Request failed" : "Invalid request body" });
  });
  return app;
}
