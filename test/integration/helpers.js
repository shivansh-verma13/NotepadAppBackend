import { randomBytes } from "node:crypto";
import { Types } from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";
import { UserModel } from "../../models/user.js";
import { NoteModel } from "../../models/note.js";
import { textLength } from "../../controllers/note-store.js";

const origin = "http://localhost:3000";

// Every note test runs once per place; see controllers/note-store.js.
export const PLACES = [["notes inside the user document", 1], ["notes collection", 2]];

// The longest of the short limit windows. The shorter ones, and the days, also start where it does.
const LIMIT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Limits count in windows cut by the wall clock, so counts start again if a test runs across a
 * boundary. This moves the test's clock to the start of a window; time still passes as usual.
 * Call it before the app is made, because each limiter keeps the clock it was made with.
 */
export function startAtNewLimitWindow(t) {
  const realNow = Date.now;
  const ahead = LIMIT_WINDOW_MS - (realNow() % LIMIT_WINDOW_MS);
  t.mock.method(Date, "now", () => realNow() + ahead);
}

// Transactions need a replica set; this one lives in memory and is thrown away.
export async function startDatabase(t, dbName = "notes_synthetic") {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  t.after(() => mongo.stop());
  return mongo.getUri(dbName);
}

/** The stored notes of an account, wherever they are, without the collection's own fields. */
export async function notesOf(ownerId) {
  const user = await UserModel.collection.findOne({ _id: ownerId });
  if (user?.notesStore !== 2) return user?.notes ?? [];
  const rows = await NoteModel.collection.find({ ownerId }).sort({ _id: 1 }).toArray();
  return rows.map(({ ownerId: _owner, createdAt: _created, updatedAt: _updated, ...note }) => note);
}

/** Writes notes straight into the database, keeping the account's totals right. */
export async function seedNotes(ownerId, notes, { replace = false } = {}) {
  const rows = notes.map(note => ({ _id: new Types.ObjectId(), ...note }));
  const user = await UserModel.collection.findOne({ _id: ownerId }, { projection: { notesStore: 1 } });
  if (user.notesStore !== 2) {
    await UserModel.collection.updateOne({ _id: ownerId }, replace ? { $set: { notes: rows } } : { $push: { notes: { $each: rows } } });
    return rows;
  }
  if (replace) await NoteModel.collection.deleteMany({ ownerId });
  if (rows.length) await NoteModel.collection.insertMany(rows.map(note => ({ ...note, ownerId })));
  const all = await notesOf(ownerId);
  await UserModel.collection.updateOne({ _id: ownerId },
    { $set: { noteCount: all.length, noteChars: all.reduce((sum, note) => sum + textLength(note.content), 0) } });
  return rows;
}

// A throwaway local database and app, with signed-up made-up accounts.
export async function startWorld(t, place, overrides = {}) {
  const uri = await startDatabase(t);
  const secret = () => randomBytes(32).toString("hex");
  process.env.JWT_SECRET = secret();
  const settings = { ...readConfig({ NODE_ENV: "test", MONGODB_URL: uri, JWT_SECRET: process.env.JWT_SECRET, COOKIE_SECRET: secret(), FRONTEND_ORIGINS: origin }), ...overrides };
  await connectToDatabase(settings.mongoUrl);
  t.after(() => disconnectFromDatabase());

  async function start(options) {
    const server = createApp({ ...settings, signUpsPerDay: 1000, authLimit: { limit: 1000 } }, { newAccountStore: place, ...options }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const port = server.address().port;
    const headers = (cookie, type = "application/json") => ({ Origin: origin, "X-Notes-Request": "1", "Content-Type": type, ...(cookie ? { Cookie: cookie } : {}) });
    async function call(path, { method = "GET", body, raw, type, cookie } = {}) {
      const response = await fetch(`http://127.0.0.1:${port}/notepad${path}`, {
        method, headers: headers(cookie, type), body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
    }
    async function register(username) {
      const response = await call("/user/register", { method: "POST", body: { name: "Made up", username, password: "a made-up password" } });
      return { cookie: response.headers.get("set-cookie").split(";")[0], username };
    }
    return { call, register, port, headers };
  }
  return { start, settings };
}
