import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createMeetingDelegation } from "../meeting-note/delegation.js";

const scope = "notes:meeting:create";
const draft = Object.freeze({
  proposalId: "fictional-proposal", userId: "video-ava", status: "approved",
  title: "Fictional telescope recap", body: "Bring a spare mount.",
  sources: [{meetingId:"demo-meeting", segmentId:"demo-1"}],
});
const context = token => ({ delegation: token, idempotencyKey:"meeting-note:v1:fictional-proposal" });
function setup() {
  let time = 1710000000000;
  const links = new Map();
  const consents = new Map([["fresh-proof", {scope, videoUserId:"video-ava", notesOwnerId:"notes-ava"}]]);
  let record = draft;
  const service = createMeetingDelegation({
    signingKey:Buffer.alloc(32, 42), now:()=>time,
    linkStore: {
      replace: async record => links.set(record.subject, record),
      get: async subject => links.get(subject),
      revokeIfOwned: async (subject, owner) => links.get(subject)?.ownerId === owner && links.delete(subject),
    },
    consumeConsent: async proof => {
      const result=consents.get(proof);
      consents.delete(proof);
      return result;
    },
    resolveVideoSession: async proof => proof === "session-ava" ? {userId:"video-ava"} : null,
    resolveNotesSession: async proof => proof === "notes-session-ava" ? {userId:"notes-ava"} : {userId:"notes-other"},
    readApproved: async () => record,
  });
  return { service, setRecord:r=>{record=r}, timePass:delta=>{time+=delta}, newConsent:(proof,owner)=>consents.set(proof,{scope,videoUserId:"video-ava",notesOwnerId:owner}) };
}

test("requires consumed explicit account consent and a matching immutable approved record", async () => {
  const {service,setRecord} = setup();
  await assert.rejects(service.issue("session-ava",draft.proposalId), /LINK_REQUIRED/);
  await assert.rejects(service.link({scope,videoUserId:"video-ava",notesOwnerId:"notes-ava"}), /LINK_CONSENT_REQUIRED/);
  assert.deepEqual(await service.link("fresh-proof"), {linked:true});
  await assert.rejects(service.link("fresh-proof"), /LINK_CONSENT_REQUIRED/);
  await assert.rejects(service.issue("forged-session",draft.proposalId), /AUTH_REQUIRED/);
  setRecord({...draft,userId:"video-other"});
  await assert.rejects(service.issue("session-ava",draft.proposalId), /APPROVAL_REQUIRED/);
  setRecord({...draft,status:"draft"});
  await assert.rejects(service.issue("session-ava",draft.proposalId), /APPROVAL_REQUIRED/);
});

test("delegation is limited to the exact payload and key; same approved save can retry", async () => {
  const {service,timePass} = setup();
  await service.link("fresh-proof");
  const token = await service.issue("session-ava",draft.proposalId);
  const check = {ownerId:"notes-ava",scope};
  assert.deepEqual(await service.authorize(context(token),draft),check);
  assert.deepEqual(await service.authorize(context(token),draft),check);
  assert.equal(await service.authorize(context(token), {...draft,body:"Different draft"}),null);
  assert.equal(await service.authorize({...context(token),idempotencyKey:"meeting-note:v1:other-proposal"},draft),null);
  assert.equal(await service.authorize(context("invalid"),draft),null);
  timePass(60_000);
  assert.equal(await service.authorize(context(token),draft),null);
});

test("unlink revokes outstanding grants, and relinking never revives them", async () => {
  const {service,newConsent} = setup();
  await service.link("fresh-proof");
  const old = context(await service.issue("session-ava",draft.proposalId));
  assert.deepEqual(await service.unlink("other-notes", "video-ava"),{revoked:false});
  assert.ok(await service.authorize(old,draft));
  assert.deepEqual(await service.unlink("notes-session-ava", "video-ava"),{revoked:true});
  assert.equal(await service.authorize(old,draft),null);
  newConsent("fresh-link","notes-new");
  await service.link("fresh-link");
  assert.equal(await service.authorize(old,draft),null);
  const current=context(await service.issue("session-ava",draft.proposalId));
  assert.equal((await service.authorize(current,draft)).ownerId,"notes-new");
});

test("the Notes HTTP receiver applies real delegation checks before a fixture save", async t => {
  const { createServer } = await import("node:http");
  const { createMeetingNoteReceiver } = await import("../meeting-note/receiver.js");
  const { notesMeetingHttpHandler } = await import("../meeting-note/http-handler.js");
  const { service } = setup();
  await service.link("fresh-proof");
  const token = await service.issue("session-ava",draft.proposalId);
  const rows=new Map();
  const receiver=createMeetingNoteReceiver({
    notesOrigin:"https://notes.example.test", authorize:service.authorize,
    createOnce: async ({ownerId,key,digest}) => {
      assert.equal(ownerId,"notes-ava");
      const existing=rows.get(key);
      if(existing && existing.digest!==digest) throw new Error("IDEMPOTENCY_CONFLICT");
      if(existing) return existing;
      const next={id:"fictional-note",digest}; rows.set(key,next); return next;
    }
  });
  const server=createServer(notesMeetingHttpHandler({receive:receiver}));
  await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok)});
  t.after(() => { server.closeAllConnections(); return new Promise(resolve=>server.close(resolve)); });
  const url="http://127.0.0.1:"+server.address().port+"/mcp/create_meeting_note";
  const post=payload=>fetch(url,{method:"POST",headers:{
    authorization:"Bearer "+token,"idempotency-key":context(token).idempotencyKey,
    "content-type":"application/json",
  },body:JSON.stringify(payload)});
  assert.equal((await post({...draft,body:"Changed before the first write."})).status,401);
  assert.equal(rows.size,0);
  const responses=await Promise.all(Array.from({length:6},()=>post(draft)));
  assert.ok(responses.every(r=>r.status===200));
  const out=await Promise.all(responses.map(r=>r.json()));
  assert.ok(out.every(x=>x.url==="https://notes.example.test/notes?note=fictional-note"));
  assert.equal(rows.size,1);
  await service.unlink("notes-session-ava","video-ava");
  assert.equal((await post(draft)).status,401);
});

test("durable-store adapter keys links by verified subject and restricts unlink to the Notes owner", async () => {
  const { createMongoMeetingLinkStore } = await import("../meeting-note/mongo-link-store.js");
  const stored = new Map();
  const collection = {
    async findOne({_id}) { return stored.get(_id); },
    async replaceOne({_id}, record, {upsert}) {
      assert.equal(record._id,_id);
      assert.equal(upsert,true);
      stored.set(_id,record);
    },
    async deleteOne({_id,ownerId}) {
      if (stored.get(_id)?.ownerId !== ownerId) return {deletedCount:0};
      stored.delete(_id);
      return {deletedCount:1};
    }
  };
  const a=createMongoMeetingLinkStore(collection);
  const b=createMongoMeetingLinkStore(collection);
  await a.replace({subject:"fixture-video",ownerId:"fixture-notes",linkId:"generation-one"});
  assert.equal((await b.get("fixture-video")).linkId,"generation-one");
  assert.equal(await b.revokeIfOwned("fixture-video","other-owner"),false);
  await b.replace({subject:"fixture-video",ownerId:"new-fixture-notes",linkId:"generation-two"});
  assert.equal(await a.revokeIfOwned("fixture-video","fixture-notes"),false);
  assert.equal(await a.revokeIfOwned("fixture-video","new-fixture-notes"),true);
  assert.equal(await b.get("fixture-video"),null);
});
