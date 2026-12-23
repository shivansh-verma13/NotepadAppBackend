import { createHash, randomBytes } from "node:crypto";
import express from "express";
import { UserModel } from "../models/user.js";
import { COOKIE_NAME } from "../utils/constants.js";
import { createRateLimit } from "../utils/rate-limit.js";
import { createRecoverySendBudget, recoveryDailyLimit } from "../utils/recovery-send-budget.js";
import { verifySession } from "../utils/token-manager.js";
import { checkPassword, hashPassword, refuseWhenBusy } from "../utils/password.js";

const TTL = 30 * 60 * 1000;
const COOLDOWN = 3 * 60 * 1000;
const digest = value => createHash("sha256").update(value).digest("hex");
const validId = value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const validToken = value => typeof value === "string" && /^[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/.test(value);
const passwordFits = (value, minimum) => typeof value === "string" && value.length >= minimum && Buffer.byteLength(value) <= 72;
const issue = id => String(id) + "." + randomBytes(32).toString("base64url");
const linkError = res => res.status(400).json({ message: "This email link is invalid, expired, or already used." });
const unavailable = res => res.status(503).json({ message: "Email recovery is unavailable. Use a saved recovery code if you have one." });

export function normalizeRecoveryEmail(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const match = value.match(/^([A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64})@([A-Za-z0-9.-]{3,253})$/);
  if (!match || value.length > 254 || /(^\.|\.$|\.\.)/.test(match[1])) return null;
  const labels = match[2].split(".");
  if (labels.length < 2 || !labels.every(part => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part))) return null;
  // Preserve the local-part exactly. Never collapse aliases or distinct mailboxes.
  return match[1] + "@" + match[2].toLowerCase();
}

export function readEmailRecoveryConfig(settings, env = process.env) {
  const from = normalizeRecoveryEmail(env.NOTES_RECOVERY_FROM);
  const provider = env.NOTES_RECOVERY_PROVIDER?.trim() || "resend";
  if (!["resend", "brevo", "mailjet"].includes(provider)) return null;
  const keys = {
    resend: env.NOTES_RECOVERY_RESEND_KEY,
    brevo: env.NOTES_RECOVERY_BREVO_KEY,
    mailjet: env.NOTES_RECOVERY_MAILJET_KEY,
  };
  const key = keys[provider]?.trim();
  const secret = provider === "mailjet" ? env.NOTES_RECOVERY_MAILJET_SECRET?.trim() : undefined;
  if (provider === "mailjet" && (!secret || key?.includes(":"))) return null;
  let origin;
  try {
    const url = new URL(env.NOTES_RECOVERY_ORIGIN ?? "");
    if (url.origin !== env.NOTES_RECOVERY_ORIGIN || url.protocol !== "https:" || !settings.origins.includes(url.origin)) return null;
    origin = url.origin;
  } catch { return null; }
  return from && key ? { provider, from, key, origin, ...(secret ? { secret } : {}) } : null;
}

export function createRecoveryMailer(config, fetcher = fetch) {
  return async function send({ to, subject, text }) {
    if (config.provider === "mailjet") {
      const r = await fetcher("https://api.mailjet.com/v3.1/send", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: "Basic " + Buffer.from(config.key + ":" + config.secret, "utf8").toString("base64"),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ Messages: [{
          From: { Email: config.from, Name: "Notes" },
          To: [{ Email: to }],
          Subject: subject,
          TextPart: text,
          TrackOpens: "disabled",
          TrackClicks: "disabled",
        }] }),
      });
      let accepted = false;
      if (r.ok) {
        const result = await r.json().catch(() => null);
        accepted = Array.isArray(result?.Messages) && result.Messages.length === 1 && result.Messages[0]?.Status === "success";
      } else {
        await r.body?.cancel();
      }
      if (!accepted) throw new Error("Recovery message delivery failed");
      return;
    }
    const brevo = config.provider === "brevo";
    const endpoint = brevo ? "https://api.brevo.com/v3/smtp/email" : "https://api.resend.com/emails";
    const auth = brevo ? { "api-key": config.key } : { Authorization: "Bearer " + config.key };
    const message = brevo ? {
      sender: { name: "Notes", email: config.from },
      to: [{ email: to, contactPixelTrackingConsent: false }],
      subject, textContent: text,
    } : { from: config.from, to: [to], subject, text };
    const r = await fetcher(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(message),
    });
    // Never include provider output, addresses, or email links in logs/errors.
    await r.body?.cancel();
    if (!r.ok) throw new Error("Recovery message delivery failed");
  };
}

export function createEmailRecoveryRouter(settings, fixture) {
  const router = express.Router();
  const config = fixture?.config ?? readEmailRecoveryConfig(settings);
  const send = fixture?.send ?? (config ? createRecoveryMailer(config) : null);
  const enabled = Boolean(config && send);
  router.emailRecoveryEnabled = enabled;
  const now = fixture?.now ?? Date.now;
  const defer = fixture?.defer ?? setImmediate;
  // Cache the native collection handle per connection. Do not buffer requests
  // against a disconnected ODM client or create an index for every send.
  let lastDatabase;
  let budgetCollection;
  const dailyLimit = fixture?.dailyLimit ?? recoveryDailyLimit(process.env.NOTES_RECOVERY_DAILY_SEND_CAP);
  const reserveSend = createRecoverySendBudget({
    collection() {
      const db = UserModel.db.db;
      if (db !== lastDatabase) {
        lastDatabase = db;
        budgetCollection = db?.collection("notes_recovery_send_budget");
      }
      return budgetCollection;
    },
    secret: settings.cookieSecret, dailyLimit, now,
  });
  let mailInFlight = 0;
  let resetJobs = 0;

  function mail(to, kind, token) {
    if (mailInFlight >= 12) throw new Error("Recovery mail capacity exhausted");
    mailInFlight += 1;
    const verify = kind === "verify";
    const link = new URL("/account/recovery", config.origin);
    link.searchParams.set("action", kind);
    link.hash = new URLSearchParams({ token }).toString();
    return Promise.resolve().then(() => send({
        to,
        subject: verify ? "Verify your Notes recovery email" : "Reset your Notes password",
        text: (verify ? "Confirm this recovery email address for Notes." : "Use this link to reset your Notes password.")
          + "\n\n" + link.href + "\n\nThis link expires in 30 minutes and can only be used once. If you did not request it, ignore this message.",
      })).finally(() => { mailInFlight -= 1; });
  }

  router.use((_req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    next();
  });
  router.get("/capability", (_req, res) => res.json({ enabled }));
  router.get("/settings", verifySession, async (_req, res, next) => {
    try {
      const u = enabled ? await UserModel.findById(res.locals.jwtData.id).select("_id +verifiedRecoveryEmail").lean() : null;
      res.json({ enabled, email: u?.verifiedRecoveryEmail ?? null });
    } catch (error) { next(error); }
  });
  const { windowMs, maxKeys, now: limitNow } = settings.authLimit ?? {};
  const limit = (name, count) => createRateLimit({
    name: `email-${name}`, windows: [{ limit: count, windowMs }], maxKeys, now: limitNow, secret: settings.limitSecret,
    message: "Too many account attempts. Please try again later.",
  });

  router.post("/enroll", refuseWhenBusy, limit("enroll", 6), verifySession, (req, res, next) => req.app.locals.accountLimit(req, res, next), async (req, res, next) => {
    if (!enabled) return unavailable(res);
    const email = normalizeRecoveryEmail(req.body?.email);
    const password = req.body?.password;
    if (!email) return res.status(422).json({ message: "Enter a valid email address." });
    if (!passwordFits(password, 6)) return res.status(401).json({ message: "Current password is incorrect." });
    try {
      const { id, sessionVersion = 0 } = res.locals.jwtData;
      const u = await UserModel.findById(id).select("password +sessionVersion +verifiedRecoveryEmail +pendingRecoveryEmail").lean();
      if (!u || (u.sessionVersion ?? 0) !== sessionVersion || !(await checkPassword(req, password, u.password))) {
        return res.status(401).json({ message: "Current password is incorrect." });
      }
      if (u.verifiedRecoveryEmail === email) return res.status(409).json({ message: "That recovery email is already verified." });
      const issued = new Date(now());
      if (+u.pendingRecoveryEmail?.sentAt > +issued - COOLDOWN) {
        return res.status(429).json({ message: "Wait a few minutes before trying again." });
      }
      if (!(await reserveSend(email))) {
        return res.status(503).json({ message: "Could not send the verification email. Try again shortly." });
      }
      const token = issue(id);
      const pending = { email, digest: digest(token), sentAt: issued, expiresAt: new Date(+issued + TTL) };
      const claimed = await UserModel.updateOne({ _id: id, password: u.password, sessionVersion: u.sessionVersion ?? null,
        $or: [{ "pendingRecoveryEmail.sentAt": { $exists: false } }, { "pendingRecoveryEmail.sentAt": { $lte: new Date(+issued - COOLDOWN) } }],
      }, { $set: { pendingRecoveryEmail: pending } });
      if (!claimed.matchedCount) return res.status(429).json({ message: "Wait a few minutes before trying again." });
      try { await mail(email, "verify", token); }
      catch {
        await UserModel.updateOne({ _id: id, "pendingRecoveryEmail.digest": pending.digest }, { $unset: { pendingRecoveryEmail: 1 } });
        return res.status(503).json({ message: "Could not send the verification email. Try again shortly." });
      }
      return res.status(202).json({ message: "Check your inbox for the verification link." });
    } catch (error) { return next(error); }
  });

  router.post("/verify", limit("verify", 10), async (req, res, next) => {
    if (!enabled) return unavailable(res);
    const token = req.body?.token;
    if (!validToken(token)) return linkError(res);
    const filter = { _id: token.slice(0, 24), "pendingRecoveryEmail.digest": digest(token), "pendingRecoveryEmail.expiresAt": { $gt: new Date(now()) } };
    try {
      const u = await UserModel.findOne(filter).select("_id +pendingRecoveryEmail").lean();
      if (!u || !normalizeRecoveryEmail(u.pendingRecoveryEmail?.email)) return linkError(res);
      const result = await UserModel.updateOne(filter, {
        $set: { verifiedRecoveryEmail: u.pendingRecoveryEmail.email },
        $unset: { pendingRecoveryEmail: 1, emailReset: 1 },
      });
      if (!result.matchedCount) return linkError(res);
      return res.json({ verified: true });
    } catch (error) { return next(error); }
  });

  async function queueReset(username, email, id) {
    const users = await UserModel.find({ username, verifiedRecoveryEmail: email, ...(id ? { _id: id } : {}) }).select("_id +sessionVersion +emailReset").limit(2).lean();
    if (users.length !== 1) return;
    const u = users[0];
    const issued = new Date(now());
    // Preserve any still-valid token when the rate budget refuses a resend.
    if (+u.emailReset?.sentAt > +issued - COOLDOWN || !(await reserveSend(email))) return;
    const token = issue(u._id);
    const claim = { email, digest: digest(token), sentAt: issued, expiresAt: new Date(+issued + TTL) };
    const result = await UserModel.updateOne({ _id: u._id, verifiedRecoveryEmail: email, sessionVersion: u.sessionVersion ?? null,
      $or: [{ "emailReset.sentAt": { $exists: false } }, { "emailReset.sentAt": { $lte: new Date(+issued - COOLDOWN) } }],
    }, { $set: { emailReset: claim } });
    if (!result.matchedCount) return;
    try { await mail(email, "reset", token); }
    catch {
      await UserModel.updateOne({ _id: u._id, "emailReset.digest": claim.digest }, { $unset: { emailReset: 1 } });
    }
  }

  router.post("/request-reset", limit("request-reset", 6), (req, res) => {
    if (!enabled) return unavailable(res);
    const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
    const email = normalizeRecoveryEmail(req.body?.email);
    const id = req.body?.accountId;
    const accepted = res.status(202).json({ message: "If those details match a verified recovery email, a reset link will be sent." });
    // Delivery and DB lookup happen after the same response for every input.
    if (!username || username.length > 100 || !email || (id && !validId(id)) || resetJobs >= 16) return accepted;
    resetJobs += 1;
    defer(() => Promise.resolve(queueReset(username, email, id)).catch(() => {
      console.warn("Notes recovery request could not be processed");
    }).finally(() => { resetJobs -= 1; }));
    return accepted;
  });

  router.post("/confirm-reset", refuseWhenBusy, limit("confirm-reset", 8), async (req, res, next) => {
    if (!enabled) return unavailable(res);
    const { token, newPassword } = req.body ?? {};
    if (!validToken(token)) return linkError(res);
    if (!passwordFits(newPassword, 15)) return res.status(422).json({ message: "Use at least 15 characters and no more than 72 UTF-8 bytes." });
    const filter = { _id: token.slice(0, 24), "emailReset.digest": digest(token), "emailReset.expiresAt": { $gt: new Date(now()) } };
    try {
      if (!(await UserModel.exists(filter))) return linkError(res);
      const password = await hashPassword(req, newPassword);
      // Recheck expiry after work and atomically consume only the matching challenge.
      filter["emailReset.expiresAt"].$gt = new Date(now());
      const result = await UserModel.updateOne(filter, {
        $set: { password }, $inc: { sessionVersion: 1 }, $unset: { emailReset: 1, pendingRecoveryEmail: 1, recoveryDigest: 1 },
      });
      if (!result.matchedCount) return linkError(res);
      res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions);
      return res.json({ reset: true });
    } catch (error) { return next(error); }
  });
  return router;
}
