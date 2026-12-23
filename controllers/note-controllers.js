import { UserModel } from "../models/user.js";
import { LooseEndMarkModel } from "../models/loose-end-mark.js";
import { createNoteControllers } from "./notes-service.js";
export const { getUserNotes, getUserNote, createUserNote, deleteNote, updateUserNote } = createNoteControllers(UserModel, Date.now, {
  removeMarks: (ownerId, noteId) => LooseEndMarkModel.deleteMany({ ownerId, noteId }),
});
