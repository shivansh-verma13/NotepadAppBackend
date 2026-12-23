import { enrollRecovery, resetPassword } from "../controllers/password-recovery.js";
import express from "express";
import {
  userLogin,
  userLogout,
  userRegister,
  verifyUser,
  deleteOwnAccount,
  logoutEverywhere,
  changePassword,
} from "../controllers/user-controllers.js";
import {
  validate,
  loginValidator,
  registerValidator,
} from "../utils/validators.js";
import { verifySession } from "../utils/token-manager.js";
import { refuseWhenBusy } from "../utils/password.js";

const userRoutes = express.Router();
// One shared allowance per account for the actions that check or change credentials.
const accountLimit = (req, res, next) => req.app.locals.accountLimit(req, res, next);

userRoutes.post("/recovery-code", verifySession, accountLimit, enrollRecovery);
userRoutes.post("/password-reset", resetPassword);
// With a full password queue, refuse before the database and the browser check do any work.
userRoutes.post("/login", validate(loginValidator), refuseWhenBusy, userLogin);
// Counted per address per day; a form that fails validation or meets a full queue does not count.
const signUpLimit = (req, res, next) => req.app.locals.signUpLimit(req, res, next);
userRoutes.post("/register", validate(registerValidator), refuseWhenBusy, signUpLimit, userRegister);
userRoutes.get("/auth", verifySession, verifyUser);
userRoutes.post("/delete-account", verifySession, accountLimit, deleteOwnAccount);
userRoutes.post("/logout", userLogout);
userRoutes.post("/logout-all", verifySession, logoutEverywhere);
userRoutes.post("/change-password", verifySession, accountLimit, changePassword);
userRoutes.get("/logout", (_req, res) => res.set("Allow", "POST").status(405).json({ message: "Use POST to log out" }));

export default userRoutes;
