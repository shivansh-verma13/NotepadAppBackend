import { randomUUID } from "node:crypto";

const day = 86_400_000;
const index = "ask_my_notes_vectors";
const fields = ["ownerId", "current", "epoch"];

export function vectorIndex(dimensions) {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 8192) throw Error("Invalid dimensions");
  return { name: index, type: "vectorSearch", definition: { fields: [
    {type: "vector", path: "embedding", numDimensions: dimensions, similarity: "cosine"},
    ...fields.map(path => ({type: "filter", path})),
  ] } };
}

export function atlasCandidates(collection) {
  return ({ ownerId, vector, epoch }) => collection.aggregate([
    {$vectorSearch: {index, path:"embedding", queryVector:vector, numCandidates:400, limit:40, filter:{ownerId:{$eq:ownerId}, current:{$eq:true},...(epoch ? {epoch:{$eq:epoch}} : {})}}},
    {$project:{_id:0, ownerId:1,epoch:1,noteId:1,revision:1,chunkId:1, score:{$meta:"vectorSearchScore"}}},
  ], {maxTimeMS:3000}).toArray();
}

export function rerank(rows, now, freshness = true) {
  return rows.map(row => {
    const time = Date.parse(row.updatedAt);
    const age = Number.isFinite(time) ? Math.max(0, now - time) / day : Infinity;
    return {...row, rank: row.score * (freshness ? 0.85 + 0.15 * 2 ** (-age / 30) : 1)};
  }).sort((a,b) => b.rank - a.rank);
}

// The embedding provider must be local/no-spend and configured with the index's exact model/version.
// state.isCurrent and state.allowed must query authoritative state, not this asynchronous search index.
// snapshots.get must enforce account and deletion boundaries, preserve immutable revision bytes, and return null for missing data.
export function askMyNotes({embed, candidates, state, snapshots, drafts, now = Date.now}) {
  async function guard(ownerId) {
    if (typeof ownerId !== "string" || !ownerId || !await state.allowed(ownerId)) throw Error("Notes search unavailable");
  }
  async function source(ownerId, ref) {
    if (ref?.type !== "noteRevision" || !Number.isSafeInteger(ref.revision) || ref.revision < 0) return null;
    return snapshots.get({ownerId,noteId:ref.noteId,revision:ref.revision,chunkId:ref.chunkId});
  }
  async function retrieve(ownerId, query, freshness = true) {
    await guard(ownerId);
    if (typeof query !== "string" || !query.trim() || query.length > 1000) throw Error("Invalid query");
    const vector = await embed(query.trim());
    if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw Error("Invalid query embedding");
    const epoch = state.epoch ? await state.epoch(ownerId) : null;
    if (state.epoch && !epoch) return [];
    const rows = await candidates({ownerId,vector,epoch});
    const hits = [];
    for (const row of rows.slice(0,40)) {
      if (row.ownerId !== ownerId || (epoch && row.epoch !== epoch) || !Number.isFinite(row.score) || row.score < 0 || row.score > 1 || !Number.isSafeInteger(row.revision) ||
          !await state.isCurrent({ownerId,noteId:row.noteId,revision:row.revision})) continue;
      const ref = {type:"noteRevision", noteId:row.noteId,revision:row.revision,chunkId:row.chunkId};
      const exact = await source(ownerId,ref);
      if (exact && typeof exact.text === "string" && exact.text.trim()) hits.push({ref,excerpt:exact.text.slice(0,600),score:row.score,updatedAt:exact.updatedAt});
    }
    return epoch && await state.epoch(ownerId) !== epoch ? [] : rerank(hits, now(), freshness).slice(0,5);
  }
  return {
    retrieve,
    async citation(ownerId, ref) { await guard(ownerId); return source(ownerId,ref); },
    async propose(ownerId, query) {
      const hits = await retrieve(ownerId,query);
      if (!hits.length) return null;
      return {proposalId:randomUUID(),title:"Notes research draft",body:hits.map((h,i)=>`[${i+1}] ${h.excerpt}`).join("\n\n"),sources:hits.map(h=>h.ref)};
    },
    async save(ownerId, proposalId, approvalReceipt) {
      await guard(ownerId);
      if (typeof proposalId !== "string" || !proposalId || typeof approvalReceipt !== "string" || !approvalReceipt) throw Error("Approval required");
      // Atomic adapter: validate server-issued one-time receipt against owner, proposal ID and immutable approved payload;
      // create once and return the original saved note on legitimate retry. Do not accept body/title from the save request.
      return drafts.saveApprovedOnce({ownerId,proposalId,approvalReceipt});
    },
  };
}
