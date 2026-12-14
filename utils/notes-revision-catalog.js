// Fictional/local reference adapter: atomic synchronous mutations, no database I/O.
export function createRevisionCatalog({maxNotes = 200, maxRevisions = 20, maxChunks = 16} = {}) {
  const accounts = new Map();
  const validId = value => typeof value === "string" && value.length > 0 && value.length <= 128;
  for (const limit of [maxNotes,maxRevisions,maxChunks]) if (!Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid limits");
  function setOptIn(ownerId, enabled) {
    if (!validId(ownerId) || typeof enabled !== "boolean") throw Error("Invalid opt-in");
    if (!enabled) accounts.delete(ownerId);
    else if (!accounts.has(ownerId)) accounts.set(ownerId,new Map());
  }
  function record({ownerId,noteId,revision,updatedAt,chunks}) {
    const account = accounts.get(ownerId);
    if (!account) return false;
    if (!validId(noteId) || !Number.isSafeInteger(revision) || revision < 0 ||
        typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt)) ||
        !Array.isArray(chunks) || chunks.length < 1 || chunks.length > maxChunks) throw Error("Invalid revision");
    const note = account.get(noteId);
    if (note?.deleted) return false;
    const exact = new Map();
    for (const {chunkId,text} of chunks) {
      if (!validId(chunkId) || exact.has(chunkId) || typeof text !== "string" || !text.trim() || text.length > 2000) throw Error("Invalid chunk");
      exact.set(chunkId,{text,updatedAt});
    }
    const store = note ?? {current:-1,revisions:new Map()};
    if (revision <= store.current) return false;
    // Fail closed instead of silently evicting a historical citation or indexing stale content.
    store.current = revision;
    if (!note && account.size >= maxNotes) return false;
    if (store.revisions.size >= maxRevisions) return false;
    store.revisions.set(revision,exact);
    account.set(noteId,store);
    return true;
  }
  function remove({ownerId,noteId}) {
    const account = accounts.get(ownerId);
    if (!account || !validId(noteId)) return false;
    // Stop accepting new entries until opt-in is reset rather than lose a tombstone.
    if (!account.has(noteId) && account.size >= maxNotes) {
      accounts.delete(ownerId);
      return false;
    }
    account.set(noteId,{deleted:true});
    return true;
  }
  return {
    setOptIn, record, remove,
    state: {
      allowed: ownerId => accounts.has(ownerId),
      isCurrent: ({ownerId,noteId,revision}) => accounts.get(ownerId)?.get(noteId)?.current === revision,
    },
    snapshots: {get({ownerId,noteId,revision,chunkId}) {
      const exact = accounts.get(ownerId)?.get(noteId)?.revisions?.get(revision)?.get(chunkId);
      return exact ? {...exact} : null;
    }},
  };
}
