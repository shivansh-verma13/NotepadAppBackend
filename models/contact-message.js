import mongoose from "mongoose";

export const CONTACT_KEEP_DAYS = 90;

// What visitors send from the contact page. Not tied to an account.
const schema = new mongoose.Schema({
  message: { type: String, required: true, maxlength: 2000 },
  reply: { type: String, maxlength: 200 },
  createdAt: { type: Date, default: Date.now },
}, { versionKey: false });
schema.index({ createdAt: 1 }, { name: "contact_messages_ttl", expireAfterSeconds: CONTACT_KEEP_DAYS * 24 * 60 * 60 });

export const ContactMessageModel = mongoose.model("ContactMessage", schema, "contact_messages");
