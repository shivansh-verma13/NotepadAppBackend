import { createHash } from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

// Logged-out cookies stay signed until they expire, so their hashes are remembered until then.
const revokedSessionSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { versionKey: false, collection: "revoked_sessions" });

export const RevokedSessionModel = mongoose.model("revokedSession", revokedSessionSchema);

const digest = token => createHash("sha256").update(token).digest("hex");
let indexReady;

export const isSessionRevoked = async token => Boolean(await RevokedSessionModel.exists({ _id: digest(token) }));

// A missing, expired or forged token has nothing to revoke. Storage failures reject.
export async function revokeSession(token) {
  let data;
  try { data = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] }); }
  catch { return; }
  if (!Number.isSafeInteger(data?.exp)) return;
  if (RevokedSessionModel.db.readyState !== 1) throw new Error("Session store unavailable");
  // Ensure the TTL index once. It only tidies up, so its failure never blocks a logout.
  indexReady ??= RevokedSessionModel.collection
    .createIndex({ expiresAt: 1 }, { name: "revoked_sessions_ttl", expireAfterSeconds: 0 })
    .catch(() => { indexReady = undefined; });
  await indexReady;
  await RevokedSessionModel.updateOne({ _id: digest(token) },
    { $setOnInsert: { expiresAt: new Date(data.exp * 1000) } }, { upsert: true });
}
