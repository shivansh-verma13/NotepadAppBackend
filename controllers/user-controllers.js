import { compare, hash } from "bcrypt";
import { UserModel } from "../models/user.js";
import { COOKIE_NAME } from "../utils/constants.js";
import { createToken } from "../utils/token-manager.js";

const emailRecoveryCapability = req => req.app?.locals?.emailRecoveryEnabled ? { emailRecoveryEnabled: true } : {};

function issueSession(req, res, user) {
  res.cookie(COOKIE_NAME, createToken(user.username, user._id.toString(), "7d", user.sessionVersion ?? 0), {
    ...req.app.locals.cookieOptions, maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

export const userRegister = async (req, res) => {
  try {
    const { name, username, password } = req.body;
    if (await UserModel.findOne({ username }).select("_id")) {
      return res.status(409).json({ message: "Username is unavailable" });
    }
    const user = new UserModel({ name, username, password: await hash(password, 10) });
    await user.save();
    issueSession(req, res, user);
    return res.status(201).json({ message: "Created User", userName: user.name, ...emailRecoveryCapability(req) });
  } catch (error) {
    // Only the username constraint represents an unavailable username. Never expose DB details.
    if (error?.code === 11000 && error?.keyPattern?.username === 1 && Object.keys(error.keyPattern).length === 1) {
      return res.status(409).json({ message: "Username is unavailable" });
    }
    return res.status(500).json({ message: "Unable to register user" });
  }
};

export const userLogin = async (req, res) => {
  try {
    const { username, password, accountId } = req.body;
    const user = await UserModel.findOne({ username, ...(accountId ? { _id: accountId } : {}) }).select("name username password +sessionVersion");
    if (!user || !(await compare(password, user.password))) {
      return res.status(401).json({ message: "Incorrect password or username" });
    }
    issueSession(req, res, user);
    return res.status(200).json({ message: "User Logged In!", name: user.name, ...emailRecoveryCapability(req) });
  } catch {
    return res.status(500).json({ message: "Unable to log in" });
  }
};

export const verifyUser = async (req, res) => {
  try {
    return res.status(200).json({ message: "Authorized", name: res.locals.sessionName, ...emailRecoveryCapability(req) });
  } catch {
    return res.status(500).json({ message: "Unable to verify user" });
  }
};

// Clearing a stale/expired session is safe and idempotent; the write boundary still applies.
export const userLogout = (req, res) => {
  res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions);
  return res.status(200).json({ message: "User logged out" });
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
        !await compare(password, user.password)) {
      return res.status(403).json({ message: "Could not verify account credentials" });
    }

    // The account owns embedded notes and create receipts. Match the verified
    // password and session version so a concurrent password reset wins.
    const versionFilter = sessionVersion === 0
      ? { $or: [{ sessionVersion: 0 }, { sessionVersion: { $exists: false } }] }
      : { sessionVersion };
    const result = await UserModel.deleteOne({ _id: id, password: user.password, ...versionFilter });
    if (result.deletedCount !== 1) {
      return res.status(409).json({ message: "Account changed. Sign in and try again." });
    }
    return res.clearCookie(COOKIE_NAME, req.app.locals.cookieOptions).sendStatus(204);
  } catch (error) {
    return next(error);
  }
};
