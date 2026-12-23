import mongoose from "mongoose";
import { decodeFormatting, maxFormattingLength } from "../utils/note-formatting.js";

// One document per note. A note only counts when its owner's notesStore is 2.
const noteSchema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  title: { type: String, required: true },
  content: { type: String, required: true },
  revision: { type: Number, default: 0, min: 0, max: Number.MAX_SAFE_INTEGER },
  formattingData: { type: String, maxlength: maxFormattingLength },
  meetingSources: { type: mongoose.Schema.Types.Mixed },
  createdAt: Date,
  updatedAt: Date,
}, { versionKey: false });
// Replies keep the shape of a note stored inside the user document.
noteSchema.set("toJSON", { transform: (_note, value) => {
  if (value.formattingData) value.formatting = decodeFormatting(value.formattingData);
  delete value.formattingData;
  delete value.ownerId;
  delete value.createdAt;
  delete value.updatedAt;
  return value;
} });
// Built by scripts/create-indexes.mjs, never at startup.
noteSchema.index({ ownerId: 1, _id: 1 }, { name: "owner_notes" });

export const NoteModel = mongoose.model("note", noteSchema);
