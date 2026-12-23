import { createHash, randomBytes } from "node:crypto";
import { compare } from "bcrypt";
import { UserModel } from "../models/user.js";
import { COOKIE_NAME } from "../utils/constants.js";
import { NEW_PASSWORD_MIN } from "../utils/validators.js";
import { hashPassword } from "../utils/password.js";

const digest = value => createHash("sha256").update(value).digest("hex");
const passwordFits = (value, minimum = 6) => typeof value === "string" && value.length >= minimum && Buffer.byteLength(value) <= 72;
const resetFailure = res => res.status(400).json({ message: "Recovery code is invalid or has already been used." });

export async function enrollRecovery(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const { id, sessionVersion = 0 } = res.locals.jwtData;
    const password = req.body?.password;
    if (!passwordFits(password)) return res.status(401).json({ message: "Current password is incorrect." });
    const user = await UserModel.findById(id).select("+sessionVersion +recoveryDigest password");
    if (!user || (user.sessionVersion ?? 0) !== sessionVersion || !(await compare(password, user.password))) {
      return res.status(401).json({ message: "Current password is incorrect." });
    }
    const code = id.toLowerCase() + "." + randomBytes(32).toString("base64url");
    const update = await UserModel.updateOne({ _id: id, password: user.password, sessionVersion: user.sessionVersion ?? null, recoveryDigest: user.recoveryDigest ?? null }, {
      $set: { recoveryDigest: digest(code) },
    });
    if (update.matchedCount !== 1) return res.status(409).json({ message: "Account changed. Sign in again." });
    return res.json({ code });
  } catch (error) { return next(error); }
}

export async function resetPassword(req, res, next) {
  res.set("Cache-Control", "no-store");
  try {
    const { code, newPassword } = req.body ?? {};
    if (!passwordFits(newPassword, NEW_PASSWORD_MIN)) return res.status(422).json({ message: `Use at least ${NEW_PASSWORD_MIN} characters and no more than 72 UTF-8 bytes.` });
    if (typeof code !== "string" || code.length > 80) return resetFailure(res);
    const value = code.trim();
    if (!/^[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/.test(value)) return resetFailure(res);
    const filter = { _id: value.slice(0, 24), recoveryDigest: digest(value) };
    if (!(await UserModel.exists(filter))) return resetFailure(res);
    const replacementCode = value.slice(0, 24) + "." + randomBytes(32).toString("base64url");
    const result = await UserModel.updateOne(filter, {
      $set: { password: await hashPassword(newPassword), recoveryDigest: digest(replacementCode) }, $inc: { sessionVersion: 1 },
      $unset: { emailReset: 1, pendingRecoveryEmail: 1 },
    });
    if (result.matchedCount !== 1) return resetFailure(res);
    res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions);
    return res.json({ code: replacementCode });
  } catch (error) { return next(error); }
}
