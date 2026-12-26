import { createHash } from "node:crypto";
import { UserModel } from "../models/user.js";

const DAY = 24 * 60 * 60 * 1000;
// Made afresh now and then, so a bad recording does not stay for ever.
export const KEEP_MS = 60 * DAY;
const timeoutMS = 3000;

const sharedStore = () => (UserModel.db.readyState === 1 ? UserModel.db.db.collection("voice_phrases") : null);
const idOf = (voice, text) => createHash("sha256").update(JSON.stringify([voice, text])).digest("hex");

/**
 * The sound of the fixed lines, kept in MongoDB so a restart does not make, or pay for, them again.
 * Nothing about any person is in it. Without the database they are made as they are asked for.
 */
export function createPhraseStore({ collection = sharedStore, now = Date.now } = {}) {
  return {
    async load(voice, text) {
      try {
        const row = await collection()?.findOne({ _id: idOf(voice, text) }, { timeoutMS });
        const audio = row?.audio?.buffer ?? null;
        return audio?.length && now() - row.at < KEEP_MS ? Buffer.from(audio) : null;
      } catch { return null; }
    },
    async save(voice, text, audio) {
      try {
        await collection()?.updateOne({ _id: idOf(voice, text) }, { $set: { audio, at: new Date(now()) } }, { upsert: true, timeoutMS });
      } catch { console.warn("A spoken line could not be kept"); }
    },
  };
}
