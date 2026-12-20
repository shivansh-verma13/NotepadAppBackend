import { enrollRecovery, resetPassword } from "../controllers/password-recovery.js";
import express from "express";
import {
  userLogin,
  userLogout,
  userRegister,
  verifyUser,
  deleteOwnAccount,
} from "../controllers/user-controllers.js";
import {
  validate,
  loginValidator,
  registerValidator,
} from "../utils/validators.js";
import { verifySession } from "../utils/token-manager.js";

const userRoutes = express.Router();

userRoutes.post("/recovery-code", verifySession, enrollRecovery);
userRoutes.post("/password-reset", resetPassword);
userRoutes.post("/login", validate(loginValidator), userLogin);
userRoutes.post("/register", validate(registerValidator), userRegister);
userRoutes.get("/auth", verifySession, verifyUser);
userRoutes.post("/delete-account", verifySession, deleteOwnAccount);
userRoutes.post("/logout", userLogout);
userRoutes.get("/logout", (_req, res) => res.set("Allow", "POST").status(405).json({ message: "Use POST to log out" }));

export default userRoutes;
