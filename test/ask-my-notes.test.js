import test from "node:test";
import assert from "node:assert/strict";
import {askMyNotes, atlasCandidates, vectorIndex} from "../controllers/ask-my-notes.js";
const now = Date.parse("2026-12-14");
function fixture(allowed=true) {
  const notes = [
    {ownerId:"fictional",noteId:"older",revision:2,chunkId:"a",score:.92,text:"Keep the moon-sail launch window open.",updatedAt:"2026-08-14"},
    {ownerId:"fictional",noteId:"fresh",revision:1,chunkId:"a",score:.87,text:"Move the moon-sail launch to Thursday.",updatedAt:"2026-12-14"},
    {ownerId:"fictional",noteId:"older",revision:1,chunkId:"a",score:.99,text:"The original moon-sail plan.",updatedAt:"2026-07-14"},
    {ownerId:"elsewhere",noteId:"foreign",revision:0,chunkId:"a",score:.99,text:"Foreign note."}
  ];
  const calls = [];
  const service = askMyNotes({
    embed: async () => {calls.push("embed"); return [1,0];},
    candidates: async () => notes,
    state:{allowed:async()=>allowed,isCurrent:async ({noteId,revision})=>noteId !== "older" || revision === 2},
    snapshots:{get:async(ref)=>notes.find(n=>["ownerId","noteId","revision","chunkId"].every(k=>n[k]===ref[k]))??null},
    drafts:{saveApprovedOnce:async(args)=>{calls.push(args);if(args.approvalReceipt!=="valid") throw Error("Invalid approval");return "fictional-note";}},
    now:()=>now
  });
  return {service,calls};
}
test("Atlas uses a filtered vector index, owner and current filters are in the vector stage", async()=>{
  assert.equal(vectorIndex(2).definition.fields[0].numDimensions,2);
  const collection={aggregate(pipe,opts){assert.deepEqual(pipe[0].$vectorSearch.filter,{ownerId:{$eq:"fictional"},current:{$eq:true}});assert.equal(opts.maxTimeMS,3000);return {toArray:async()=>[]};}};
  assert.deepEqual(await atlasCandidates(collection)({ownerId:"fictional",vector:[0,1]}),[]);
});
test("freshness changes order; historical and cross-account documents are excluded from default search", async()=>{
  const {service}=fixture();
  assert.deepEqual((await service.retrieve("fictional","moon-sail",false)).map(x=>x.ref.noteId),["older","fresh"]);
  assert.deepEqual((await service.retrieve("fictional","moon-sail",true)).map(x=>x.ref.noteId),["fresh","older"]);
  assert.equal((await service.citation("fictional",{type:"noteRevision",noteId:"older",revision:1,chunkId:"a"})).text,"The original moon-sail plan.");
  assert.equal(await service.citation("fictional",{type:"noteRevision",noteId:"foreign",revision:0,chunkId:"a"}),null);
});
test("opt-out makes no embedding call; drafts write nothing and save is approval gated",async()=>{
  const disabled=fixture(false);
  await assert.rejects(disabled.service.retrieve("fictional","moon-sail"),/unavailable/);
  assert.deepEqual(disabled.calls,[]);
  const {service,calls}=fixture();
  const proposal=await service.propose("fictional","moon-sail");
  assert.equal(proposal.sources[0].type,"noteRevision");
  assert.deepEqual(calls,["embed"]);
  await assert.rejects(service.save("fictional",proposal.proposalId),/Approval required/);
  assert.deepEqual(calls,["embed"]);
  await assert.rejects(service.save("fictional",proposal.proposalId,"invalid"),/Invalid approval/);
  assert.equal(await service.save("fictional",proposal.proposalId,"valid"),"fictional-note");
});
