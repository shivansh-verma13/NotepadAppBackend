import { Types } from "mongoose";
import { UserModel } from "../models/user.js";
import { NoteModel } from "../models/note.js";

/*
 * Notes live in one of two places. users.notesStore says which:
 * missing = inside the user document, 2 = the notes collection.
 * Every write to the old place requires notesStore != 2 and every write to the new
 * place requires notesStore == 2 and changes the user document, so a write can never
 * land in a place the account has just left.
 */
export const MOVED = 2;
export const NOTE_LIMIT = 200;
export const DEFAULT_MAX_LIBRARY_CHARS = 1_000_000;
export const RECEIPT_LIMIT = 1000;

// Counted the way MongoDB's $strLenCP counts.
export const textLength = value => (typeof value === "string" ? [...value].length : 0);

const lengths = input => ({ $reduce: {
  input, initialValue: 0,
  in: { $add: ["$$value", { $strLenCP: { $ifNull: ["$$this.content", ""] } }] },
} });
const allNotes = { $ifNull: ["$notes", []] };

export const roomForNote = (content, maxChars) => ({ $lte: [{ $add: [lengths(allNotes), textLength(content)] }, maxChars] });

// An edit may always make a note shorter, even in a library that is already too big.
function roomForEdit(noteID, content, maxChars) {
  const id = new Types.ObjectId(noteID);
  const only = op => lengths({ $filter: { input: allNotes, as: "note", cond: { [op]: ["$$note._id", id] } } });
  const size = textLength(content);
  return { $or: [{ $lte: [size, only("$eq")] }, { $lte: [{ $add: [only("$ne"), size] }, maxChars] }] };
}

/** Runs the write that matches the account's place, and once more if the place just changed. */
export async function onPlace(placeOf, inUser, moved) {
  const place = await placeOf();
  const result = await (place === MOVED ? moved() : inUser());
  if (result !== null) return result;
  const latest = await placeOf();
  if (latest === place) return null;
  return latest === MOVED ? moved() : inUser();
}

export async function inTransaction(connection, work) {
  const session = await connection.startSession();
  try {
    return await session.withTransaction(() => work(session), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }
}

/**
 * Adds a note to the notes collection, using native collections so that fields outside
 * the schemas are kept. Returns null if the account is not there, not moved or full.
 */
export function addMovedNote({ users, notes, connection = UserModel.db }, ownerId, note, { receipts, receipt, maxChars }) {
  return inTransaction(connection, async session => {
    const limit = maxChars - textLength(note.content);
    if (limit < 0) return null;
    const filter = { _id: ownerId, notesStore: MOVED, noteCount: { $not: { $gte: NOTE_LIMIT } }, noteChars: { $not: { $gt: limit } } };
    if (receipt) {
      filter[`${receipts}.key`] = { $ne: receipt.key };
      filter[`${receipts}.${RECEIPT_LIMIT - 1}`] = { $exists: false };
    }
    const claimed = await users.updateOne(filter, {
      $inc: { noteCount: 1, noteChars: textLength(note.content), noteWrites: 1 },
      ...(receipt && { $push: { [receipts]: receipt } }),
    }, { session });
    if (claimed.matchedCount !== 1) return null;
    const time = new Date();
    await notes.insertOne({ ...note, ownerId, createdAt: time, updatedAt: time }, { session });
    return true;
  });
}

export function createNoteStore(users = UserModel, noteModel = NoteModel) {
  const oid = value => new Types.ObjectId(value);
  const native = () => ({ users: users.collection, notes: noteModel.collection, connection: users.db });
  const inUser = owner => ({ _id: owner, notesStore: { $ne: MOVED } });
  const byRevision = revision => revision === 0 ? { $or: [{ revision: 0 }, { revision: { $exists: false } }] } : { revision };
  const userFilter = (owner, noteID, revision) => revision === undefined
    ? { ...inUser(owner), "notes._id": noteID }
    : { ...inUser(owner), notes: { $elemMatch: { _id: noteID, ...byRevision(revision) } } };

  async function placeOf(owner) {
    const user = await users.findById(owner, { notesStore: 1 });
    return user?.notesStore === MOVED ? MOVED : 1;
  }
  const movedList = (owner, { lean, fields, ids } = {}) => {
    const query = noteModel.find({ ownerId: owner, ...(ids && { _id: { $in: ids } }) }, fields).sort({ _id: 1 });
    return lean ? query.lean() : query;
  };

  /** All notes, or only those with the given ids. Null if there is no such account. */
  async function list(owner, { lean = false, fields, ids } = {}) {
    let projection = { notes: 1, notesStore: 1 };
    if (fields) projection = { notesStore: 1, "notes._id": 1, ...Object.fromEntries(Object.keys(fields).map(key => [`notes.${key}`, 1])) };
    if (ids) projection = { notesStore: 1, notes: { $filter: { input: allNotes, as: "note", cond: { $in: ["$$note._id", ids.map(oid)] } } } };
    const query = users.findById(owner, projection);
    const user = await (lean ? query.lean() : query);
    if (!user) return null;
    return user.notesStore === MOVED ? movedList(owner, { lean, fields, ids }) : user.notes ?? [];
  }

  async function get(owner, noteID) {
    const user = await users.findOne({ _id: owner }, { notesStore: 1, notes: { $elemMatch: { _id: noteID } } });
    if (!user) return null;
    if (user.notesStore === MOVED) return noteModel.findOne({ _id: noteID, ownerId: owner });
    return user.notes?.[0] ?? null;
  }

  async function has(owner, noteID) {
    return onPlace(() => placeOf(owner),
      async () => (await users.exists({ ...inUser(owner), "notes._id": noteID })) ? true : null,
      async () => (await noteModel.exists({ _id: noteID, ownerId: owner })) ? true : null,
    ).then(Boolean);
  }

  /** The notes and create receipts, for answering a create that added nothing. */
  async function state(owner) {
    const user = await users.findById(owner, { notes: 1, noteCreates: 1, notesStore: 1 });
    if (!user) return null;
    return { noteCreates: user.noteCreates, notes: user.notesStore === MOVED ? await movedList(owner) : user.notes ?? [] };
  }

  // Replies hold only the changed note, or the whole list for older clients.
  const after = async (owner, noteID, single) => ({
    notes: single ? await noteModel.find({ _id: noteID, ownerId: owner }) : await movedList(owner),
  });
  const options = (noteID, single) => ({ new: true, runValidators: true,
    projection: single ? { notes: { $elemMatch: { _id: noteID } } } : { notes: 1 } });

  function create(owner, { note, receipt, single, maxChars }) {
    const filter = { ...inUser(owner), $expr: { $lt: [{ $size: allNotes }, NOTE_LIMIT] }, $and: [{ $expr: roomForNote(note.content, maxChars) }] };
    if (receipt) {
      filter["noteCreates.key"] = { $ne: receipt.key };
      filter.$expr = { $and: [filter.$expr, { $lt: [{ $size: { $ifNull: ["$noteCreates", []] } }, RECEIPT_LIMIT] }] };
    }
    const push = { notes: note, ...(receipt && { noteCreates: receipt }) };
    return onPlace(() => placeOf(owner),
      () => users.findOneAndUpdate(filter, { $push: push }, options(note._id, single)),
      async () => {
        const added = { ...note, _id: note._id ?? new Types.ObjectId(), revision: 0 };
        if (!await addMovedNote(native(), oid(owner), added, { receipts: "noteCreates", receipt, maxChars })) return null;
        return after(owner, added._id, single);
      });
  }

  function update(owner, { noteID, content, formattingData, expectedRevision, single, maxChars, legacyUpdate }) {
    const filter = { ...userFilter(owner, noteID, expectedRevision), $expr: roomForEdit(noteID, content, maxChars) };
    const changed = options(noteID, single);
    return onPlace(() => placeOf(owner),
      // Older clients omit formatting. Keep it only if the existing text is unchanged.
      () => formattingData === undefined
        ? users.findOneAndUpdate(filter, legacyUpdate(noteID, content), { ...changed, updatePipeline: true })
        : users.findOneAndUpdate(filter, {
          $set: { "notes.$.content": content, ...(formattingData && { "notes.$.formattingData": formattingData }) },
          ...(!formattingData && { $unset: { "notes.$.formattingData": 1 } }),
          $inc: { "notes.$.revision": 1 },
        }, changed),
      async () => {
        const { users: owners, notes, connection } = native();
        const target = { _id: oid(noteID), ownerId: oid(owner), ...(expectedRevision !== undefined && byRevision(expectedRevision)) };
        const done = await inTransaction(connection, async session => {
          const current = await notes.findOne(target, { session });
          if (!current) return null;
          const growth = textLength(content) - textLength(current.content);
          const claimed = await owners.updateOne(
            { _id: oid(owner), notesStore: MOVED, ...(growth > 0 && { noteChars: { $not: { $gt: maxChars - growth } } }) },
            { $inc: { noteChars: growth, noteWrites: 1 } }, { session });
          if (claimed.matchedCount !== 1) return null;
          const dropFormatting = formattingData === undefined ? current.content !== content : !formattingData;
          await notes.updateOne(target, {
            $set: { content, updatedAt: new Date(), ...(formattingData && { formattingData }) },
            ...(dropFormatting && { $unset: { formattingData: 1 } }),
            $inc: { revision: 1 },
          }, { session });
          return true;
        });
        return done ? after(owner, noteID, single) : null;
      });
  }

  function remove(owner, { noteID, expectedRevision, single }) {
    return onPlace(() => placeOf(owner),
      () => users.findOneAndUpdate(userFilter(owner, noteID, expectedRevision), { $pull: { notes: { _id: noteID } } },
        { new: true, runValidators: true, projection: single ? { _id: 1 } : { notes: 1 } }),
      async () => {
        const { users: owners, notes, connection } = native();
        const target = { _id: oid(noteID), ownerId: oid(owner), ...(expectedRevision !== undefined && byRevision(expectedRevision)) };
        const done = await inTransaction(connection, async session => {
          const current = await notes.findOne(target, { session });
          if (!current) return null;
          // Also drop the copy the move left behind, so deleted means deleted.
          const claimed = await owners.updateOne({ _id: oid(owner), notesStore: MOVED },
            { $pull: { notes: { _id: oid(noteID) } },
              $inc: { noteCount: -1, noteChars: -textLength(current.content), noteWrites: 1 } }, { session });
          if (claimed.matchedCount !== 1) return null;
          await notes.deleteOne(target, { session });
          return true;
        });
        if (!done) return null;
        return single ? {} : after(owner);
      });
  }

  return { list, get, has, state, create, update, remove };
}
