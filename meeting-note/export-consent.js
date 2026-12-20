import {createHash, randomBytes} from "node:crypto";

const safeRef=/^[A-Za-z0-9_-]{1,100}$/;
const proofPattern=/^[A-Za-z0-9_-]{43}$/;
const hash=value=>createHash("sha256").update(value).digest("hex");

function snapshot(draft) {
  if (typeof draft?.title!=="string" || !draft.title.trim() || draft.title.length>120 ||
      typeof draft.body!=="string" || !draft.body.trim() || draft.body.length>16000 ||
      !Array.isArray(draft.sources) || draft.sources.length>50 ||
      !draft.sources.every(s=>s && typeof s.meetingId==="string" && safeRef.test(s.meetingId) &&
        typeof s.segmentId==="string" && safeRef.test(s.segmentId))) throw new Error("EXPORT_UNAVAILABLE");
  return {title:draft.title.trim(),body:draft.body,sources:draft.sources.map(({meetingId,segmentId})=>({meetingId,segmentId}))};
}

/**
 * Server-only one-off export. Start resolves a VideoMeet session, not a Notes identity.
 * Notes verification must enforce its session, CSRF and exact origin on each authenticated POST.
 * The opaque proof travels in a protected request body, never a query string or a URL.
 */
export function createNotesExportConsent({requests,resolveVideoSession,resolveNotesRequest,readApproved,createOnce,notesOrigin,now=Date.now,lifetimeMs=300000,deadline=Infinity}) {
  const origin=new URL(notesOrigin);
  if (origin.protocol!=="https:" || origin.username || origin.password || origin.pathname!=="/" ||
      origin.search || origin.hash || !Number.isSafeInteger(lifetimeMs) || lifetimeMs<1000 || lifetimeMs>300000 ||
      (deadline!==Infinity && (!Number.isSafeInteger(deadline)||deadline<=0))) {
    throw new Error("INVALID_EXPORT_CONFIG");
  }
  const date=()=>new Date(now());
  function proofId(proof) {
    if(typeof proof!=="string"||!proofPattern.test(proof)) throw new Error("EXPORT_UNAVAILABLE");
    return hash(proof);
  }
  async function notesActor(req) {
    const actor=await resolveNotesRequest(req);
    if(typeof actor?.ownerId!=="string"||!safeRef.test(actor.ownerId)||
      typeof actor.sessionId!=="string"||!actor.sessionId||actor.sessionId.length>512||
      typeof actor.label!=="string"||!actor.label||actor.label.length>120||actor.writeVerified!==true) {
      throw new Error("NOTES_SIGN_IN_REQUIRED");
    }
    return {ownerId:actor.ownerId,notesSession:hash(actor.sessionId),label:actor.label};
  }

  // A trusted server reader checks current account approval and cited evidence.
  // Do not accept a browser claim, cache its payload, or write after unavailability.
  async function currentDraft(videoUserId,proposalId) {
    if(typeof videoUserId!=="string"||!safeRef.test(videoUserId)||
      typeof proposalId!=="string"||!safeRef.test(proposalId))throw new Error("EXPORT_UNAVAILABLE");
    const approved=await readApproved(videoUserId,proposalId);
    if(approved?.userId!==videoUserId||approved.proposalId!==proposalId||approved.status!=="approved") {
      throw new Error("EXPORT_UNAVAILABLE");
    }
    return snapshot(approved);
  }

  async function revalidate(row) {
    if(!row)throw new Error("EXPORT_UNAVAILABLE");
    const draft=await currentDraft(row.videoUserId,row.proposalId);
    if(hash(JSON.stringify(draft))!==row.digest||!(row.expiresAt>date()))throw new Error("EXPORT_UNAVAILABLE");
    return draft;
  }

  async function start(videoSession,proposalId,{expiresAt:externalDeadline=Infinity}={}) {
    const actor=await resolveVideoSession(videoSession);
    if(typeof actor?.userId!=="string"||!safeRef.test(actor.userId))throw new Error("VIDEOMEET_SIGN_IN_REQUIRED");
    const draft=await currentDraft(actor.userId,proposalId);
    const proof=randomBytes(32).toString("base64url");
    const issuedAt=now();
    if(issuedAt>=deadline ||
        (externalDeadline!==Infinity&&(!Number.isSafeInteger(externalDeadline)||externalDeadline<=issuedAt)))
      throw new Error("EXPORT_UNAVAILABLE");
    const expiresAt=new Date(Math.min(issuedAt+lifetimeMs,deadline,externalDeadline));
    const key="meeting-note:v1:"+hash(JSON.stringify([actor.userId,proposalId]));
    await requests.create({_id:proofId(proof),expiresAt,key,digest:hash(JSON.stringify(draft)),
      videoUserId:actor.userId,proposalId,state:"pending"});
    return {proof,consentUrl:new URL("/export/meeting",origin).href,expiresAt:expiresAt.getTime()};
  }

  async function preview(req,proof) {
    const actor=await notesActor(req);
    const row=await requests.bindIfActive(proofId(proof),actor,date());
    const draft=await revalidate(row);
    return {notesAccount:actor.label,draft,expiresAt:row.expiresAt.toISOString()};
  }

  async function confirm(req,proof,consent) {
    const actor=await notesActor(req);
    if(consent!=="save-this-recap")throw new Error("EXPORT_CONSENT_REQUIRED");
    const row=await requests.approveIfBound(proofId(proof),actor,date());
    const draft=await revalidate(row);
    // Exact repeats are allowed to recover a lost response; the durable writer returns
    // one note for owner+key; a repeated request cannot overwrite a changed snapshot.
    const note=await createOnce({ownerId:actor.ownerId,key:row.key,digest:row.digest,draft});
    if(typeof note?.id!=="string"||!safeRef.test(note.id))throw new Error("INVALID_NOTE_ID");
    const url=new URL("/notes",origin);
    url.searchParams.set("note",note.id);
    return {noteId:note.id,url:url.href};
  }

  async function decline(req,proof) {
    const actor=await notesActor(req);
    return {declined:await requests.declineIfPending(proofId(proof),actor,date())};
  }
  return {start,preview,confirm,decline};
}

export function createMongoExportRequests(collection) {
  const active=(id,now)=>({_id:id,expiresAt:{$gt:now}});
  const bound=({ownerId,notesSession})=>({ownerId,notesSession});
  const opts={returnDocument:"after",includeResultMetadata:false};
  return {
    ensureIndex:()=>collection.createIndex({expiresAt:1},{name:"meeting_export_expiry",expireAfterSeconds:0}),
    create:row=>collection.insertOne(row),
    bindIfActive:(id,actor,now)=>collection.findOneAndUpdate(
      {...active(id,now),state:{$in:["pending","approved"]},$or:[{ownerId:{$exists:false}},bound(actor)]},
      {$set:bound(actor)},opts
    ),
    approveIfBound:(id,actor,now)=>collection.findOneAndUpdate(
      {...active(id,now),state:{$in:["pending","approved"]},...bound(actor)},{$set:{state:"approved"}},opts
    ),
    declineIfPending:async(id,actor,now)=>(await collection.deleteOne(
      {...active(id,now),state:"pending",...bound(actor)}
    )).deletedCount===1,
  };
}
