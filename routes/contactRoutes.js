import express from "express";
import { CONTACT_KEEP_DAYS, ContactMessageModel } from "../models/contact-message.js";
import { verifySession } from "../utils/token-manager.js";
import { isOwner } from "../utils/owner.js";

// A ceiling on stored messages, so the form cannot be used to fill the database.
export const CONTACT_MAX_STORED = 1000;

const contactRoutes = express.Router();

const dropOld = () => ContactMessageModel.deleteMany({ createdAt: { $lt: new Date(Date.now() - CONTACT_KEEP_DAYS * 24 * 60 * 60 * 1000) } });

const validate = (req, res, next) => {
  const { message, reply = "", ...rest } = req.body ?? {};
  if (typeof message !== "string" || typeof reply !== "string" || Object.keys(rest).length ||
      !message.trim() || message.trim().length > 2000 || reply.trim().length > 200) {
    return res.status(400).json({ message: "Write a message of up to 2000 characters." });
  }
  res.locals.contact = { message: message.trim(), ...(reply.trim() && { reply: reply.trim() }) };
  return next();
};

// Anyone may write, signed in or not: people who are locked out need this most.
const senderLimit = (req, res, next) => req.app.locals.contactLimit(req, res, next);
const dayLimit = (req, res, next) => req.app.locals.contactDayLimit(req, res, next);

contactRoutes.post("/", validate, senderLimit, dayLimit, async (req, res, next) => {
  try {
    await dropOld();
    if (await ContactMessageModel.estimatedDocumentCount() >= CONTACT_MAX_STORED) {
      return res.status(503).json({ message: "Messages can’t be taken right now. Please try again later." });
    }
    await ContactMessageModel.create(res.locals.contact);
    // Not awaited: a slow mail provider must not hold up the sender.
    void req.app.locals.contactAlert?.();
    return res.status(201).json({ message: "Sent" });
  } catch (error) { return next(error); }
});

// Everyone but the owner is told there is nothing here.
const ownerOnly = (req, res, next) => isOwner(req, res.locals.jwtData.id) ? next() : res.status(404).json({ message: "Not found" });

contactRoutes.get("/messages", verifySession, ownerOnly, async (_req, res, next) => {
  try {
    await dropOld();
    const messages = await ContactMessageModel.find().sort({ createdAt: -1 }).limit(100).lean();
    const total = await ContactMessageModel.countDocuments();
    res.set("Cache-Control", "no-store");
    return res.json({ messages, total });
  } catch (error) { return next(error); }
});

contactRoutes.delete("/messages/:id", verifySession, ownerOnly, async (req, res, next) => {
  if (!/^[a-f\d]{24}$/i.test(req.params.id)) return res.status(404).json({ message: "Not found" });
  try {
    await ContactMessageModel.deleteOne({ _id: req.params.id });
    return res.sendStatus(204);
  } catch (error) { return next(error); }
});

export default contactRoutes;
