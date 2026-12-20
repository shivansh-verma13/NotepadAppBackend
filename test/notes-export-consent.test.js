import {test} from "node:test";
import assert from "node:assert/strict";
import {createNotesExportConsent} from "../meeting-note/export-consent.js";

function setup() {
  const rows=new Map(), notes=new Map();
  let clock=1760000000000, calls=0;
  const owner={ownerId:"notes-ava",sessionId:"notes-session-current",label:"Ava’s Notes",writeVerified:true};
  const outsider={...owner,ownerId:"notes-bob",sessionId:"unrelated"};
  const approved={userId:"video-user",proposalId:"fixture-draft",status:"approved",
    title:"Northline review",body:"Bring the sample mockups.",sources:[{meetingId:"m1",segmentId:"s1"}]};
  const active=(id,d)=>{const row=rows.get(id);return row?.expiresAt>d?row:null;};
  const same=(row,actor)=>row?.ownerId===actor.ownerId&&row?.notesSession===actor.notesSession;
  const requests={
    create:async row=>rows.set(row._id,structuredClone(row)),
    bindIfActive:async(id,actor,now)=>{
      const row=active(id,now);
      if(!row || row.ownerId&&!same(row,actor))return null;
      Object.assign(row,{ownerId:actor.ownerId,notesSession:actor.notesSession});
      return structuredClone(row);
    },
    approveIfBound:async(id,actor,now)=>{
      const row=active(id,now);
      if(!same(row,actor))return null;
      row.state="approved";
      return structuredClone(row);
    },
    declineIfPending:async(id,actor,now)=>{
      const row=active(id,now);
      return same(row,actor)&&row.state==="pending"&&rows.delete(id);
    },
  };
  const svc=createNotesExportConsent({
    requests,now:()=>clock,notesOrigin:"https://notes.example.test",
    resolveVideoSession:async v=>v==="video-session"?{userId:"video-user"}:null,
    resolveNotesRequest:async req=>req,
    readApproved:async()=>approved,
    createOnce:async({ownerId,key,digest,draft})=>{
      calls++;
      const id=ownerId+"-"+key;
      const found=notes.get(id);
      if(found && found.digest!==digest)throw new Error("IDEMPOTENCY_CONFLICT");
      if(!found)notes.set(id,{id:"sample-note-1",digest,draft});
      return notes.get(id);
    },
  });
  return {svc,rows,notes,owner,outsider,approved,advance:n=>{clock+=n},writes:()=>calls};
}

test("independent sign-ins: starting or previewing an export does not save or link accounts",async()=>{
  const {svc,rows,owner,writes,approved}=setup();
  await assert.rejects(svc.start(null,approved.proposalId),/VIDEOMEET_SIGN_IN_REQUIRED/);
  const req=await svc.start("video-session",approved.proposalId);
  assert.equal(req.consentUrl,"https://notes.example.test/export/meeting");
  assert.equal(Number.isFinite(req.expiresAt),true);
  assert.ok(!rows.has(req.proof));
  assert.equal([...rows.values()][0].ownerId,undefined);
  assert.equal([...rows.values()][0].draft,undefined,"pending proof storage must not contain the raw recap");
  await assert.rejects(svc.preview(null,req.proof),/NOTES_SIGN_IN_REQUIRED/);
  await assert.rejects(svc.preview({...owner,writeVerified:false},req.proof),/NOTES_SIGN_IN_REQUIRED/);
  await assert.rejects(svc.confirm(owner,req.proof,"save-this-recap"),/EXPORT_UNAVAILABLE/);
  const shown=await svc.preview(owner,req.proof);
  assert.equal(shown.notesAccount,"Ava’s Notes");
  assert.equal(shown.draft.body,approved.body);
  await assert.rejects(svc.confirm(owner,req.proof,""),/EXPORT_CONSENT_REQUIRED/);
  assert.equal(writes(),0);
});

test("consent binds the signed-in Notes session; repeated writes return the same note",async()=>{
  const {svc,owner,outsider,approved,notes}=setup();
  const a=await svc.start("video-session",approved.proposalId);
  const b=await svc.start("video-session",approved.proposalId);
  await svc.preview(owner,a.proof);
  await assert.rejects(svc.preview(outsider,a.proof),/EXPORT_UNAVAILABLE/);
  await assert.rejects(svc.confirm({...owner,sessionId:"new-sign-in"},a.proof,"save-this-recap"),/EXPORT_UNAVAILABLE/);
  await svc.preview(owner,b.proof);
  const results=await Promise.all([a,b,a].map(x=>svc.confirm(owner,x.proof,"save-this-recap")));
  assert.ok(results.every(r=>r.url==="https://notes.example.test/notes?note=sample-note-1"));
  assert.equal(notes.size,1);
  assert.equal([...notes.values()][0].draft.body,"Bring the sample mockups.");
});

test("declining or expiring without confirmation leaves both apps unchanged",async()=>{
 const {svc,owner,outsider,approved,advance,writes}=setup();
 const decline=await svc.start("video-session",approved.proposalId);
 await svc.preview(owner,decline.proof);
 assert.deepEqual(await svc.decline(outsider,decline.proof),{declined:false});
 assert.deepEqual(await svc.decline(owner,decline.proof),{declined:true});
 await assert.rejects(svc.confirm(owner,decline.proof,"save-this-recap"),/EXPORT_UNAVAILABLE/);
 const expired=await svc.start("video-session",approved.proposalId);
 advance(300000);
 await assert.rejects(svc.preview(owner,expired.proof),/EXPORT_UNAVAILABLE/);
 assert.equal(writes(),0);
});

test("withdrawing the VideoMeet approval or changing its snapshot blocks Notes before a write",async()=>{
  const {svc,owner,approved,writes}=setup();
  const revoke=await svc.start("video-session",approved.proposalId);
  await svc.preview(owner,revoke.proof);
  approved.status="revoked";
  await assert.rejects(svc.preview(owner,revoke.proof),/EXPORT_UNAVAILABLE/);
  await assert.rejects(svc.confirm(owner,revoke.proof,"save-this-recap"),/EXPORT_UNAVAILABLE/);

  approved.status="approved";
  const changed=await svc.start("video-session",approved.proposalId);
  await svc.preview(owner,changed.proof);
  approved.body="A different snapshot";
  await assert.rejects(svc.preview(owner,changed.proof),/EXPORT_UNAVAILABLE/);
  await assert.rejects(svc.confirm(owner,changed.proof,"save-this-recap"),/EXPORT_UNAVAILABLE/);
  assert.equal(writes(),0);
});
