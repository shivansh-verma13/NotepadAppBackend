import { addMovedNote, DEFAULT_MAX_LIBRARY_CHARS, MOVED, onPlace, roomForNote } from '../controllers/note-store.js';

// Use native Mongo collections so that the note and its receipt are written together.
// Capture errors at the HTTP boundary; do not expose owner or duplicate receipt details.
export function createMongoMeetingNoteWriter({users, notes, connection, ownerObjectId, newNoteObjectId, maxChars = DEFAULT_MAX_LIBRARY_CHARS}) {
  return async function createOnce({ownerId,key,digest,draft}) {
    const owner = ownerObjectId(ownerId);
    const id = newNoteObjectId();
    const note = { _id: id, title: draft.title, content: draft.body, revision: 0, meetingSources: draft.sources };
    const receipt = { key, digest, noteId: id };
    const placeOf = async () => (await users.findOne({_id: owner}, {projection: {notesStore: 1}}))?.notesStore === MOVED ? MOVED : 1;
    const added = await onPlace(placeOf, async () => {
      const result = await users.updateOne({
        _id: owner,
        notesStore: { $ne: MOVED },
        'meetingNoteReceipts.key': { $ne: key },
        $expr: { $and: [
          { $lt: [{ $size: { $ifNull: ['$notes', []] } }, 200] },
          { $lt: [{ $size: { $ifNull: ['$meetingNoteReceipts', []] } }, 1000] },
          roomForNote(draft.body, maxChars),
        ] },
      }, { $push: { notes: note, meetingNoteReceipts: receipt } });
      return result.modifiedCount === 1 ? true : null;
    }, () => addMovedNote({users, notes, ...(connection && {connection})}, owner, note,
      {receipts: 'meetingNoteReceipts', receipt, maxChars}));
    if (added) return {id: String(id)};
    const existing = await users.findOne(
      {_id: owner, 'meetingNoteReceipts.key': key},
      {projection: {_id: 0, 'meetingNoteReceipts.$': 1}},
    );
    const previous = existing?.meetingNoteReceipts?.[0];
    if (!previous) throw new Error('NOTE_CREATE_UNAVAILABLE');
    if (previous.digest !== digest) throw new Error('IDEMPOTENCY_CONFLICT');
    const present = await placeOf() === MOVED
      ? await notes.findOne({_id: previous.noteId, ownerId: owner}, {projection: {_id: 1}})
      : await users.findOne({_id: owner, 'notes._id': previous.noteId}, {projection: {_id: 1}});
    if (!present) throw new Error('NOTE_NO_LONGER_AVAILABLE');
    return {id: String(previous.noteId)};
  };
}
