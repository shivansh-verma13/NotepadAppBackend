/*
 * Moving notes between the user document and the notes collection. Nothing here runs by
 * itself; scripts/move-notes.mjs, move-notes-back.mjs and clear-old-notes.mjs call it.
 * One account is one transaction: it is either fully changed or not touched at all.
 */
import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { UserModel } from "../models/user.js";
import { NoteModel } from "../models/note.js";
import { MOVED, textLength, inTransaction } from "../controllers/note-store.js";

const { EJSON } = mongoose.mongo.BSON;
// Keep the exact stored number types while copying.
const exact = { promoteValues: false };
const added = ["ownerId", "createdAt", "updatedAt"];

export const KEEP_OLD_DAYS = 14;
// Room for clocks that disagree between servers.
const SKEW_MS = 60_000;

export class MoveMismatch extends Error {}

/*
 * An older server does not know the flag and saves into the old array, where nothing
 * reads it. Such a note is newer than the move and has no row. Without movedAt the age
 * cannot be judged, so any note without a row counts.
 */
function assertNothingStranded(old, rows, movedAt) {
  const inRows = new Set(rows.map(row => String(row._id)));
  // Note IDs hold whole seconds.
  const since = movedAt ? Math.floor((movedAt.getTime() - SKEW_MS) / 1000) * 1000 : 0;
  if (old.some(note => !inRows.has(String(note?._id)) && !(note?._id?.getTimestamp?.().getTime() < since))) {
    throw new MoveMismatch("the old array holds a newer note that is not in the collection");
  }
}

const sortKeys = value => Array.isArray(value) ? value.map(sortKeys)
  : value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])]))
    : value;

/** A hash of every field and type of every note, independent of order. */
export function fingerprint(notes) {
  const rows = notes.map(note => EJSON.stringify(sortKeys(note), { relaxed: false })).sort();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

const withoutAdded = row => Object.fromEntries(Object.entries(row).filter(([key]) => !added.includes(key)));
const collections = connection => ({
  users: connection.db.collection(UserModel.collection.collectionName),
  notes: connection.db.collection(NoteModel.collection.collectionName),
});
const charsIn = notes => notes.reduce((total, note) => total + textLength(note.content), 0);

function moveOne(connection, ownerId, { apply, onCopied }) {
  const { users, notes } = collections(connection);
  let outcome;
  return inTransaction(connection, async session => {
    outcome = null;
    // Writing first makes a save that arrives now wait, then retry in the new place.
    const claimed = await users.updateOne({ _id: ownerId, notesStore: { $ne: MOVED } },
      // The database's clock, not the one of the computer running this.
      { $set: { notesStore: MOVED }, $currentDate: { movedAt: true }, $inc: { noteWrites: 1 } }, { session });
    if (claimed.matchedCount !== 1) return;
    const user = await users.findOne({ _id: ownerId }, { session, projection: { notes: 1 }, ...exact });
    const old = user.notes ?? [];
    if (!Array.isArray(old) || old.some(note => !note?._id || added.some(key => Object.hasOwn(note, key)))) {
      throw new MoveMismatch("a stored note has an unexpected shape");
    }
    // Rows left by an earlier move back are out of date; the user document is the truth.
    await notes.deleteMany({ ownerId }, { session });
    if (old.length) {
      await notes.insertMany(old.map(note => ({ ...note, ownerId,
        createdAt: note._id.getTimestamp(), updatedAt: note._id.getTimestamp() })), { session });
    }
    await onCopied?.({ session, ownerId, users, notes });
    const copy = await notes.find({ ownerId }, { session, ...exact }).toArray();
    if (copy.length !== old.length || fingerprint(copy.map(withoutAdded)) !== fingerprint(old)) {
      throw new MoveMismatch("the copy differs from the original");
    }
    const chars = charsIn(old);
    await users.updateOne({ _id: ownerId }, { $set: { noteCount: old.length, noteChars: chars } }, { session });
    const kept = await users.findOne({ _id: ownerId }, { session, projection: { notes: 1 }, ...exact });
    if (fingerprint(kept.notes ?? []) !== fingerprint(old)) throw new MoveMismatch("the old array changed");
    outcome = { notes: old.length, chars };
    if (!apply) await session.abortTransaction();
  }).then(() => outcome);
}

function moveOneBack(connection, ownerId, { apply, onCopied }) {
  const { users, notes } = collections(connection);
  let outcome;
  return inTransaction(connection, async session => {
    outcome = null;
    const claimed = await users.updateOne({ _id: ownerId, notesStore: MOVED }, { $inc: { noteWrites: 1 } }, { session });
    if (claimed.matchedCount !== 1) return;
    const user = await users.findOne({ _id: ownerId }, { session, projection: { noteCount: 1, movedAt: 1, "notes._id": 1 } });
    const rows = await notes.find({ ownerId }, { session, ...exact }).sort({ _id: 1 }).toArray();
    // Never replace the array with fewer notes than the account says it has.
    if (rows.length !== user.noteCount) throw new MoveMismatch("the number of notes differs from the account's count");
    assertNothingStranded(user.notes ?? [], rows, user.movedAt);
    const restored = rows.map(withoutAdded);
    await users.updateOne({ _id: ownerId },
      { $set: { notes: restored }, $unset: { notesStore: 1, movedAt: 1, noteCount: 1, noteChars: 1, noteWrites: 1 } }, { session });
    await onCopied?.({ session, ownerId, users, notes });
    const written = await users.findOne({ _id: ownerId }, { session, projection: { notes: 1 }, ...exact });
    if (fingerprint(written.notes ?? []) !== fingerprint(restored)) throw new MoveMismatch("the restored array differs");
    // The array is checked, so the rows go. Left behind they would outlive later deletions.
    await notes.deleteMany({ ownerId }, { session });
    outcome = { notes: restored.length, chars: charsIn(restored) };
    if (!apply) await session.abortTransaction();
  }).then(() => outcome);
}

const clearedBefore = () => new Date(Date.now() - KEEP_OLD_DAYS * 24 * 60 * 60 * 1000);
const oldArrays = () => ({ notesStore: MOVED, movedAt: { $lte: clearedBefore() }, "notes.0": { $exists: true } });

function clearOne(connection, ownerId, { apply }) {
  const { users, notes } = collections(connection);
  let outcome;
  return inTransaction(connection, async session => {
    outcome = null;
    const claimed = await users.updateOne({ ...oldArrays(), _id: ownerId }, { $inc: { noteWrites: 1 } }, { session });
    if (claimed.matchedCount !== 1) return;
    const user = await users.findOne({ _id: ownerId }, { session, projection: { noteCount: 1, movedAt: 1, "notes._id": 1, "notes.content": 1 } });
    const rows = await notes.find({ ownerId }, { session, projection: { _id: 1 } }).toArray();
    // Keep the old copy if the collection is not complete.
    if (rows.length !== user.noteCount) throw new MoveMismatch("the number of notes differs from the account's count");
    assertNothingStranded(user.notes, rows, user.movedAt);
    await users.updateOne({ _id: ownerId }, { $set: { notes: [] } }, { session });
    outcome = { notes: user.notes.length, chars: charsIn(user.notes) };
    if (!apply) await session.abortTransaction();
  }).then(() => outcome);
}

const tasks = {
  move: { one: moveOne, filter: () => ({ notesStore: { $ne: MOVED } }), todo: "move", done: "Moved" },
  back: { one: moveOneBack, filter: () => ({ notesStore: MOVED }), todo: "move back", done: "Moved" },
  clear: { one: clearOne, filter: oldArrays, todo: `clear of old notes (moved over ${KEEP_OLD_DAYS} days ago)`, done: "Cleared" },
};

/** Stops at the first account that fails. A dry run does all the work, then cancels it. */
export async function runMove({ connection, back = false, clear = false, apply = false, ownerId, onCopied, log = console.log }) {
  const { users } = collections(connection);
  const task = tasks[clear ? "clear" : back ? "back" : "move"];
  const filter = { ...task.filter(), ...(ownerId && { _id: ownerId }) };
  const ids = (await users.find(filter, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray()).map(user => user._id);
  const total = { found: ids.length, accounts: 0, notes: 0, chars: 0, ok: true };
  log(`${apply ? "APPLY" : "DRY RUN (nothing is saved)"}: ${ids.length} account(s) to ${task.todo}`);
  for (const id of ids) {
    try {
      const moved = await task.one(connection, id, { apply, onCopied });
      if (!moved) continue;
      total.accounts += 1;
      total.notes += moved.notes;
      total.chars += moved.chars;
    } catch (error) {
      total.ok = false;
      // Database messages can quote stored text, so only our own are shown.
      const reason = error instanceof MoveMismatch ? error.message : `database error ${error?.code ?? error?.name}`;
      log(`STOPPED at account ${id}: ${reason}. That account is unchanged.`);
      break;
    }
  }
  log(`${apply ? task.done : "Checked"}: ${total.accounts} account(s), ${total.notes} note(s), ${total.chars} character(s)`);
  return total;
}

const usage = "Options: --apply  and one of --user <id> | --username <name> | --all";

/** Reads the address only from the environment, never from a .env file. */
export async function cli(args, { back = false, clear = false, env = process.env } = {}) {
  const options = { apply: false };
  let username;
  let all = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--apply") options.apply = true;
    else if (arg === "--all") all = true;
    else if (arg === "--user" && /^[a-f\d]{24}$/i.test(args[index + 1] ?? "")) options.ownerId = new mongoose.Types.ObjectId(args[++index]);
    else if (arg === "--username" && args[index + 1]) username = args[++index];
    else throw new Error(usage);
  }
  const chosen = [all, Boolean(options.ownerId), Boolean(username)].filter(Boolean).length;
  if (chosen > 1 || (options.apply && chosen !== 1)) throw new Error(usage);
  if (!env.MONGODB_URL) throw new Error("Set MONGODB_URL in this shell first");
  await mongoose.connect(env.MONGODB_URL, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
  try {
    const connection = mongoose.connection;
    console.log(`Database: ${connection.name}`);
    const { users } = collections(connection);
    if (username) {
      const matches = await users.find({ username }, { projection: { _id: 1 } }).limit(2).toArray();
      if (matches.length !== 1) throw new Error("That username does not match exactly one account");
      options.ownerId = matches[0]._id;
    } else if (options.ownerId && !await users.findOne({ _id: options.ownerId }, { projection: { _id: 1 } })) {
      throw new Error("No account has that id");
    }
    return await runMove({ connection, back, clear, ...options });
  } finally {
    await mongoose.disconnect();
  }
}
