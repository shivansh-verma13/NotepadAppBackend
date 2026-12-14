import {randomUUID} from "node:crypto";

const key = (ownerId, noteId) => JSON.stringify([ownerId,noteId]);
const idOk = v => typeof v === "string" && v.length > 0 && v.length <= 128;
const revOk = v => Number.isSafeInteger(v) && v >= 0;

// Requires a replica set and two collections in the same database. The owner document is
// written on every mutation to serialize opt-out, deletion and indexing for that owner.
export function mongoRevisionCatalog({client, owners, notes}) {
  async function tx(work) {
    const session = client.startSession();
    try { return await session.withTransaction(() => work({session})); }
    finally { await session.endSession(); }
  }
  async function setOptIn(ownerId, enabled) {
    if (!idOk(ownerId) || typeof enabled !== "boolean") throw Error("Invalid opt-in");
    return tx(async o => {
      const prior = await owners.findOne({_id:ownerId},o);
      if (enabled && prior?.enabled) return prior.epoch;
      const epoch = randomUUID();
      await owners.updateOne({_id:ownerId},{$set:{epoch,enabled,noteCount:0},$inc:{clock:1}},{...o,upsert:true});
      if (!enabled) await notes.deleteMany({ownerId},o);
      return enabled ? epoch : null;
    });
  }
  async function mutate(ownerId, epoch, fn) {
    return tx(async o => {
      const filter={_id:ownerId,epoch,enabled:true};
      if (!(await owners.updateOne(filter,{$inc:{clock:1}},o)).matchedCount) return false;
      return fn(o,filter);
    });
  }
  async function record({ownerId,epoch,noteId,revision,updatedAt,chunks}) {
    if (!idOk(ownerId)||!idOk(epoch)||!idOk(noteId)||!revOk(revision)|| typeof updatedAt !== "string" ||
        !Number.isFinite(Date.parse(updatedAt))||!Array.isArray(chunks)||!chunks.length||chunks.length>16) throw Error("Invalid revision");
    const ids = new Set();
    const exact = chunks.map(chunk => {
      const {chunkId,text}=chunk??{};
      if (!idOk(chunkId)||ids.has(chunkId)||typeof text!=="string"||!text.trim()||text.length>2000) throw Error("Invalid chunk");
      ids.add(chunkId);
      return {chunkId,text};
    });
    return mutate(ownerId,epoch,async (o,ownerFilter)=>{
      const _id=key(ownerId,noteId), prior=await notes.findOne({_id,epoch},o);
      if (prior?.deleted||revision<=(prior?.current??-1)) return false;
      if (!prior && !(await owners.updateOne({...ownerFilter,noteCount:{$lt:200}},{$inc:{noteCount:1}},o)).matchedCount) return false;
      if (prior?.revisions.length>=20) {
        await notes.updateOne({_id,epoch},{$set:{current:revision}},o);
        return false;
      }
      await notes.updateOne({_id},{$set:{ownerId,epoch,current:revision},$push:{revisions:{revision,updatedAt,chunks:exact}}},{...o,upsert:true});
      return true;
    });
  }
  async function remove({ownerId,epoch,noteId}) {
    if (!idOk(ownerId)||!idOk(epoch)||!idOk(noteId)) throw Error("Invalid deletion");
    return mutate(ownerId,epoch,async (o,ownerFilter)=>{
      const _id=key(ownerId,noteId);
      if (!await notes.findOne({_id,epoch},o) && !(await owners.updateOne({...ownerFilter,noteCount:{$lt:200}},{$inc:{noteCount:1}},o)).matchedCount) {
        await owners.updateOne(ownerFilter,{$set:{enabled:false,noteCount:0}},o);
        await notes.deleteMany({ownerId},o);
        return false;
      }
      await notes.updateOne({_id},{$set:{ownerId,epoch,deleted:true},$unset:{current:"",revisions:""}},{...o,upsert:true});
      return true;
    });
  }
  const active = ownerId => owners.findOne({_id:ownerId,enabled:true});
  async function read(ownerId,noteId) {
    const owner=await active(ownerId);
    if (!owner) return null;
    const note=await notes.findOne({_id:key(ownerId,noteId),epoch:owner.epoch,deleted:{$ne:true}});
    return note&&(await active(ownerId))?.epoch===owner.epoch ? note : null;
  }
  return {setOptIn,record,remove,epoch:async ownerId=>(await active(ownerId))?.epoch??null,
    state:{allowed:async ownerId=>Boolean(await active(ownerId)),isCurrent:async ({ownerId,noteId,revision})=>{
      const note=await read(ownerId,noteId);
      return note?.current===revision && note.revisions.some(r=>r.revision===revision);
    }},
    snapshots:{get:async ({ownerId,noteId,revision,chunkId})=>{
      const note=await read(ownerId,noteId);
      const exact=note?.revisions.find(r=>r.revision===revision);
      const chunk=exact?.chunks.find(c=>c.chunkId===chunkId);
      return chunk ? {text:chunk.text,updatedAt:exact.updatedAt} : null;
    }},
  };
}
