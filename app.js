import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import router from "./routes/index.js";
import { createEmailRecoveryRouter } from "./routes/emailRecoveryRoutes.js";
import { createResearchRouter } from "./routes/researchRoutes.js";
import mongoose from "mongoose";
import { requestBoundary, WRITE_HEADER } from "./utils/request-boundary.js";
import { createAuthLimiter } from "./utils/auth-limiter.js";
import { proxyBoundary } from "./utils/proxy-boundary.js";
import { createNotesExportRouter } from "./meeting-note/export-consent-route.js";

export function createApp(settings, { researchFixture, liveResearch, emailRecoveryFixture, notesExportFixture } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.locals.cookieOptions = settings.cookieOptions;
  app.use("/notepad", proxyBoundary(settings.proxySecret));
  app.use(requestBoundary(settings.origins));
  app.use(cors({
    origin: settings.origins, credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", WRITE_HEADER],
    exposedHeaders: ["Retry-After"],
  }));
  if (settings.registrationPaused) {
    app.post("/notepad/user/register", (_req, res) =>
      res.status(503).json({ message: "Registration is temporarily unavailable." }));
  }
  const authLimiter = createAuthLimiter(settings.authLimit);
  app.post(["/notepad/user/login", "/notepad/user/register"], authLimiter);
  for (const path of ["/notepad/user/recovery-code", "/notepad/user/password-reset"]) {
    app.post(path, createAuthLimiter({ ...settings.authLimit, limit: 8 }));
  }
  const noteBody = express.json({ limit: "256kb" });
  app.post("/notepad/notes/newNote", noteBody);
  app.patch("/notepad/notes/updateNote", noteBody);
  app.use(express.json({ limit: "128kb" }));
  app.use(cookieParser(settings.cookieSecret));
  if (!settings.production && notesExportFixture) {
    app.use("/notepad/notes-export", createNotesExportRouter(notesExportFixture));
  }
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
  app.use("/notepad", router);
  app.use((error, _req, res, _next) => {
    const status = error.type === "entity.too.large" ? 413 : error.type === "entity.parse.failed" ? 400 : 500;
    res.status(status).json({ message: status === 500 ? "Request failed" : "Invalid request body" });
  });
  return app;
}
