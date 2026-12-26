import mongoose from "mongoose";
import { decodeFormatting, maxFormattingLength } from "../utils/note-formatting.js";

const noteSchema = new mongoose.Schema({
  title: { type: String, required: true },
  content: { type: String, required: true },
  revision: { type: Number, default: 0, min: 0, max: Number.MAX_SAFE_INTEGER },
  // Compact storage keeps formatting for up to 200 notes within the user document budget.
  formattingData: { type: String, maxlength: maxFormattingLength },
});
noteSchema.set("toJSON", { transform: (_note, value) => {
  if (value.formattingData) value.formatting = decodeFormatting(value.formattingData);
  delete value.formattingData;
  return value;
} });

const recoveryChallengeSchema = new mongoose.Schema({
  email: { type: String, required: true },
  digest: { type: String, required: true },
  sentAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { _id: false });

const consentSchema = new mongoose.Schema({
  version: { type: Number, required: true },
  at: { type: Date, required: true },
}, { _id: false });

const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  username: { type: String, required: true },
  password: { type: String, required: true },
  sessionVersion: { type: Number, min: 0, select: false },
  recoveryDigest: { type: String, select: false },
  verifiedRecoveryEmail: { type: String, select: false },
  pendingRecoveryEmail: { type: recoveryChallengeSchema, select: false },
  emailReset: { type: recoveryChallengeSchema, select: false },
  notes: [noteSchema],
  // 2 means the notes collection holds this account's notes; see controllers/note-store.js.
  notesStore: { type: Number },
  // When the collection took over. Newer notes in the old array were written by an older server.
  movedAt: { type: Date },
  noteCount: { type: Number },
  noteChars: { type: Number },
  noteWrites: { type: Number },
  aiConsent: { ask: consentSchema, photo: consentSchema, tidy: consentSchema, dictate: consentSchema },
  aiInvited: { type: Boolean },
  // Set only while the person has Margin's voice turned on; see routes/voiceRoutes.js.
  voiceConsent: consentSchema,
  noteCreates: [{
    _id: false,
    key: { type: String, required: true },
    hash: { type: String, required: true },
    issuedAt: { type: Number, required: true },
    noteId: { type: mongoose.Schema.Types.ObjectId },
  }],
});

// Metadata only: connections keep autoIndex=false. Build explicitly after an approved audit.
userSchema.index({ username: 1 }, { unique: true, name: "username_unique" });

export const UserModel = mongoose.model("user", userSchema);
