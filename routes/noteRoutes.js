import express from "express";
import {
  createUserNote,
  deleteNote,
  getUserNotes,
  updateUserNote,
} from "../controllers/note-controllers.js";
import { verifySession } from "../utils/token-manager.js";

const noteRoutes = express.Router();

noteRoutes.get("/all-notes", verifySession, getUserNotes);
noteRoutes.post("/newNote", verifySession, createUserNote);
noteRoutes.delete("/deleteNote/:noteID", verifySession, deleteNote);
noteRoutes.patch("/updateNote", verifySession, updateUserNote);

export default noteRoutes;
