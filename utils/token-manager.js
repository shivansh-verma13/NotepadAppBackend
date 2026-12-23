import { randomUUID } from "node:crypto";
import { UserModel } from "../models/user.js";
import jwt from "jsonwebtoken";
import { COOKIE_NAME } from "./constants.js";
import { isSessionRevoked } from "./revoked-sessions.js";
// The unique ID keeps each sign-in separate, so logging out one never ends another.
export const createToken = (username,id,expiresIn,sessionVersion = 0) => jwt.sign({username,id,sessionVersion},process.env.JWT_SECRET,{expiresIn,algorithm:"HS256",jwtid:randomUUID()});
export const verifyToken = (req,res,next) => {
  const token = req.signedCookies?.[COOKIE_NAME];
  if (typeof token !== "string" || !token.trim()) return res.status(401).json({message:"Authentication required"});
  try {
    const data = jwt.verify(token,process.env.JWT_SECRET,{algorithms:["HS256"]});
    if (typeof data !== "object" || typeof data.id !== "string" || !/^[a-f\d]{24}$/i.test(data.id)) return res.status(401).json({message:"Authentication required"});
    res.locals.jwtData = data;
  } catch { return res.status(401).json({message:"Authentication required"}); }
  return next();
};

export const verifySession = (req, res, next) => verifyToken(req, res, async () => {
  try {
    const { id, sessionVersion = 0 } = res.locals.jwtData;
    const [user, revoked] = await Promise.all([
      UserModel.findById(id).select("+sessionVersion name").lean(),
      isSessionRevoked(req.signedCookies[COOKIE_NAME]),
    ]);
    if (revoked || !user || !Number.isSafeInteger(sessionVersion) || sessionVersion !== (user.sessionVersion ?? 0)) {
      return res.status(401).json({ message: "Authentication required" });
    }
    res.locals.sessionName = user.name;
    return next();
  } catch (error) { return next(error); }
});
