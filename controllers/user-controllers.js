import { isOwner } from "../utils/owner.js";
import { UserModel } from "../models/user.js";
import { COOKIE_NAME } from "../utils/constants.js";
import { createToken } from "../utils/token-manager.js";
import { revokeSession } from "../utils/revoked-sessions.js";
import { deleteAccount, removeUsageData } from "../utils/account-data.js";
import { NEW_PASSWORD_MIN } from "../utils/validators.js";
import { checkPassword, hashPassword, needsRehash, passwordsBusy, passwordsWaiting, replacePassword, unknownUserHash } from "../utils/password.js";
import { signInRefused } from "../utils/sign-in-gate.js";
import { QueueBusy } from "../utils/work-queue.js";
import { MOVED } from "./note-store.js";

// Only the owner's account is told it has a message inbox.
const inbox = (req, id) => (isOwner(req, id) ? { inbox: true } : {});
const emailRecoveryCapability = req => req.app?.locals?.emailRecoveryEnabled ? { emailRecoveryEnabled: true } : {};

function issueSession(req, res, user) {
  res.cookie(COOKIE_NAME, createToken(user.username, user._id.toString(), "7d", user.sessionVersion ?? 0), {
    ...req.app.locals.cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

const accountsFull = res => res.status(403).json({ status: "accounts-full", message: "Sign-up is full right now." });

export const userRegister = async (req, res) => {
  try {
    const { name, username, password, turnstileToken } = req.body;
    const { turnstile, maxAccounts, newAccountStore, reservedUsernames } = req.app?.locals ?? {};
    const refused = await turnstile?.verify(req, turnstileToken, "sign-up");
    if (refused) return res.status(refused.status).json(refused.body);
    if (reservedUsernames?.includes(username) || await UserModel.findOne({ username }).select("_id")) {
      return res.status(409).json({ message: "Username is unavailable" });
    }
    if (maxAccounts && await UserModel.countDocuments() >= maxAccounts) return accountsFull(res);
    const user = new UserModel({ name, username, password: await hashPassword(req, password),
      ...(newAccountStore === MOVED && { notesStore: MOVED, movedAt: new Date(), noteCount: 0, noteChars: 0 }) });
    await user.save();
    if (maxAccounts) {
      // Count again with this account in. Sign-ups running together can refuse each
      // other at the limit, but can never pass it.
      let fits = false;
      try { fits = await UserModel.countDocuments() <= maxAccounts; }
      finally { if (!fits) await UserModel.deleteOne({ _id: user._id }); }
      if (!fits) return accountsFull(res);
    }
    issueSession(req, res, user);
    return res.status(201).json({ message: "Created User", userName: user.name, ...emailRecoveryCapability(req) });
  } catch (error) {
    if (error instanceof QueueBusy) return passwordsBusy(res);
    // Only the username constraint represents an unavailable username. Never expose DB details.
    if (error?.code === 11000 && error?.keyPattern?.username === 1 && Object.keys(error.keyPattern).length === 1) {
      return res.status(409).json({ message: "Username is unavailable" });
    }
    return res.status(500).json({ message: "Unable to register user" });
  }
};

export const userLogin = async (req, res) => {
  let attempt;
  try {
    const { username, password, accountId } = req.body;
    // After repeated failures, or under pressure, a browser check is needed. Nobody is locked out.
    attempt = await req.app.locals.turnstile?.loginAttempt(req, username, req.body.turnstileToken, res.locals);
    if (attempt?.refused) return res.status(attempt.refused.status).json(attempt.refused.body);
    const user = await UserModel.findOne({ username, ...(accountId ? { _id: accountId } : {}) }).select("name username password +sessionVersion");
    const matches = await checkPassword(req, password, user?.password ?? await unknownUserHash, { reserved: attempt?.checked === true });
    if (!user || !matches) {
      return res.status(401).json({ message: "Incorrect password or username", ...(attempt?.checkNext && { turnstile: "required" }) });
    }
    await attempt?.giveBack();
    if (needsRehash(user.password) && !passwordsWaiting()) {
      // Best effort, and only when nobody is waiting: sign-in succeeds either way and the next
      // one tries again. The filter lets a concurrent change win.
      try { await UserModel.updateOne({ _id: user._id, password: user.password }, { $set: { password: await hashPassword(req, password) } }); }
      catch { console.warn("A password hash could not be upgraded"); }
    }
    issueSession(req, res, user);
    return res.status(200).json({ message: "User Logged In!", name: user.name, ...emailRecoveryCapability(req), ...inbox(req, user._id) });
  } catch (error) {
    if (error instanceof QueueBusy) {
      // No password was compared, so this was not a guess.
      await attempt?.giveBack();
      return signInRefused(req, res, attempt?.checked);
    }
    return res.status(500).json({ message: "Unable to log in" });
  }
};

export const verifyUser = async (req, res) => {
  try {
    return res.status(200).json({ message: "Authorized", name: res.locals.sessionName, ...emailRecoveryCapability(req), ...inbox(req, res.locals.jwtData.id) });
  } catch {
    return res.status(500).json({ message: "Unable to verify user" });
  }
};

// Clearing a stale/expired session is safe and idempotent; the write boundary still applies.
export const userLogout = async (req, res) => {
  try {
    await revokeSession(req.signedCookies?.[COOKIE_NAME]);
  } catch {
    // Keep the cookie so that the person can retry and really end the session.
    return res.status(503).json({ message: "Unable to log out. Please try again." });
  }
  res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions);
  return res.status(200).json({ message: "User logged out" });
};

export const logoutEverywhere = async (req, res, next) => {
  try {
    await UserModel.updateOne({ _id: res.locals.jwtData.id }, { $inc: { sessionVersion: 1 } });
    res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions);
    return res.status(200).json({ message: "Logged out everywhere" });
  } catch (error) {
    return next(error);
  }
};

export const changePassword = async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const { password, newPassword } = req.body ?? {};
  const fits = (value, minimum) => typeof value === "string" && value.length >= minimum && Buffer.byteLength(value) <= 72;
  if (!fits(password, 6) || !fits(newPassword, NEW_PASSWORD_MIN) || Object.keys(req.body).length !== 2) {
    return res.status(400).json({ message: `Enter your current password and a new one of at least ${NEW_PASSWORD_MIN} characters.` });
  }
  try {
    const { id, sessionVersion = 0 } = res.locals.jwtData;
    const user = await UserModel.findById(id).select("username password +sessionVersion").lean();
    const replacement = user && sessionVersion === (user.sessionVersion ?? 0)
      && await replacePassword(req, { password, stored: user.password, newPassword });
    // 403, not 401: a mistyped password must not look like a signed-out session.
    if (!replacement) {
      return res.status(403).json({ message: "Current password is incorrect." });
    }
    const result = await UserModel.updateOne(
      { _id: id, password: user.password, sessionVersion: user.sessionVersion ?? null },
      { $set: { password: replacement }, $inc: { sessionVersion: 1 },
        $unset: { emailReset: 1, pendingRecoveryEmail: 1, recoveryDigest: 1 } });
    if (result.matchedCount !== 1) {
      return res.status(409).json({ message: "Account changed. Sign in and try again." });
    }
    issueSession(req, res, { ...user, sessionVersion: sessionVersion + 1 });
    // The old recovery code is gone; the verified recovery email stays.
    return res.status(200).json({ message: "Password changed", recoveryCodeCleared: true });
  } catch (error) {
    return next(error);
  }
};

export const deleteOwnAccount = async (req, res, next) => {
  const { password, confirmDelete } = req.body ?? {};
  if (confirmDelete !== true || typeof password !== "string" ||
      password.length < 6 || Buffer.byteLength(password) > 72 ||
      Object.keys(req.body).length !== 2) {
    return res.status(400).json({ message: "Password and account deletion confirmation are required" });
  }

  try {
    const { id, sessionVersion = 0 } = res.locals.jwtData;
    const user = await UserModel.findById(id).select("password +sessionVersion").lean();
    if (!user || sessionVersion !== (user.sessionVersion ?? 0) ||
        !await checkPassword(req, password, user.password)) {
      return res.status(403).json({ message: "Could not verify account credentials" });
    }

    // The account owns embedded notes and create receipts. Match the verified
    // password and session version so a concurrent password reset wins.
    const versionFilter = sessionVersion === 0
      ? { $or: [{ sessionVersion: 0 }, { sessionVersion: { $exists: false } }] }
      : { sessionVersion };
    if (!await deleteAccount({ _id: id, password: user.password, ...versionFilter })) {
      return res.status(409).json({ message: "Account changed. Sign in and try again." });
    }
    await removeUsageData(id);
    return res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions).sendStatus(204);
  } catch (error) {
    return next(error);
  }
};
