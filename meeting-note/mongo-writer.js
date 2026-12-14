// Use the native Mongo user collection so the receipt and note are one document update.
// Capture errors at the HTTP boundary; do not expose owner or duplicate receipt details.
export function createMongoMeetingNoteWriter({users, ownerObjectId, newNoteObjectId}) {
  return async function createOnce({ownerId,key,digest,draft}) {
    const owner = ownerObjectId(ownerId);
    const id = newNoteObjectId();
    const filter = {
      _id: owner,
      'meetingNoteReceipts.key': { $ne: key },
      $expr: { $and: [
        { $lt: [{ $size: { $ifNull: ['$notes', []] } }, 200] },
        { $lt: [{ $size: { $ifNull: ['$meetingNoteReceipts', []] } }, 1000] },
      ] },
    };
    const result = await users.updateOne(filter, { $push: {
      notes: { _id: id, title: draft.title, content: draft.body, revision: 0, meetingSources: draft.sources },
      meetingNoteReceipts: { key, digest, noteId: id },
    } });
    if (result.modifiedCount === 1) return {id: String(id)};
    const existing = await users.findOne(
      {_id: owner, 'meetingNoteReceipts.key': key},
      {projection: {_id: 0, 'meetingNoteReceipts.$': 1}},
    );
    const receipt = existing?.meetingNoteReceipts?.[0];
    if (!receipt) throw new Error('NOTE_CREATE_UNAVAILABLE');
    if (receipt.digest !== digest) throw new Error('IDEMPOTENCY_CONFLICT');
    const present = await users.findOne({_id: owner, 'notes._id': receipt.noteId}, {projection: {_id: 1}});
    if (!present) throw new Error('NOTE_NO_LONGER_AVAILABLE');
    return {id: String(receipt.noteId)};
  };
}
