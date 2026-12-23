import mongoose from "mongoose";

// The ID joins owner, note and line key, so one tick can never be stored twice.
const markSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  ownerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  noteId: { type: mongoose.Schema.Types.ObjectId, required: true },
  key: { type: String, required: true },
}, { versionKey: false, collection: "loose_end_marks" });

// Metadata only: build with scripts/create-indexes.mjs.
markSchema.index({ ownerId: 1, noteId: 1 }, { name: "loose_end_owner_note" });

export const LooseEndMarkModel = mongoose.model("looseEndMark", markSchema);
