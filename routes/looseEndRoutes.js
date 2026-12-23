import express from "express";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";
import { verifySession } from "../utils/token-manager.js";
import { createNoteStore } from "../controllers/note-store.js";

export const MAX_MARKS = 2000;
const looseEndRoutes = express.Router();
const limit = kind => (req, res, next) => req.app.locals.noteLimits[kind](req, res, next);

looseEndRoutes.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

looseEndRoutes.get("/done", verifySession, limit("read"), async (_req, res, next) => {
  try {
    const marks = await LooseEndMarkModel.find({ ownerId: res.locals.jwtData.id }, { _id: 0, noteId: 1, key: 1 }).limit(MAX_MARKS).lean();
    return res.json({ done: marks.map(mark => ({ noteId: String(mark.noteId), key: mark.key })) });
  } catch (error) { return next(error); }
});

looseEndRoutes.patch("/done", verifySession, limit("write"), async (req, res, next) => {
  const { noteId, key, done } = req.body ?? {};
  if (Object.keys(req.body ?? {}).length !== 3 || typeof noteId !== "string" || !/^[a-f\d]{24}$/i.test(noteId)
      || typeof key !== "string" || !/^[a-f\d]{64}$/.test(key) || typeof done !== "boolean") {
    return res.status(400).json({ message: "Provide a note, a line key and whether it is done." });
  }
  try {
    const ownerId = res.locals.jwtData.id.toLowerCase();
    const note = noteId.toLowerCase();
    // Someone else's note and a missing note look the same.
    if (!await createNoteStore().has(ownerId, note)) return res.status(404).json({ message: "Note not found" });
    const id = `${ownerId}:${note}:${key}`;
    if (!done) await LooseEndMarkModel.deleteOne({ _id: id, ownerId });
    else {
      if (await LooseEndMarkModel.countDocuments({ ownerId }) >= MAX_MARKS && !await LooseEndMarkModel.exists({ _id: id, ownerId })) {
        return res.status(409).json({ message: "Too many finished items are saved." });
      }
      await LooseEndMarkModel.updateOne({ _id: id, ownerId }, { $setOnInsert: { noteId: note, key } }, { upsert: true });
    }
    return res.json({ noteId: note, key, done });
  } catch (error) { return next(error); }
});

export default looseEndRoutes;
