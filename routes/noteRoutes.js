import express from "express";
import {
  createUserNote,
  deleteNote,
  getUserNotes,
  getUserNote,
  updateUserNote,
} from "../controllers/note-controllers.js";
import { verifySession } from "../utils/token-manager.js";

const noteRoutes = express.Router();

// Limits are per signed-in user, so they run after the session check.
const limit = kind => (req, res, next) => req.app.locals.noteLimits[kind](req, res, next);

noteRoutes.get("/all-notes", verifySession, limit("load"), getUserNotes);
noteRoutes.get("/:noteID", verifySession, limit("read"), getUserNote);
noteRoutes.post("/newNote", verifySession, limit("write"), createUserNote);
noteRoutes.delete("/deleteNote/:noteID", verifySession, limit("write"), deleteNote);
noteRoutes.patch("/updateNote", verifySession, limit("write"), updateUserNote);

export default noteRoutes;
