import express from "express";
import mongoose from "mongoose";
import {UserModel} from "../models/user.js";
import {NoteModel} from "../models/note.js";
import {createNotesExportConsent,createMongoExportRequests} from "./export-consent.js";
import {createNotesExportRouter} from "./export-consent-route.js";
import {createMongoMeetingNoteWriter} from "./mongo-writer.js";
import {validKey,preparePath,readPath,notesOrigin,videoOrigin,verifySigned,signedPost,proposalScope} from "./public-notes-transport.mjs";

export async function openPublicNotesExport(settings,env=process.env,fetcher=fetch,now=Date.now){
  const prepareKey=env.VIDEOMEET_NOTES_PREPARE_KEY,readKey=env.VIDEOMEET_NOTES_READ_KEY;
  if(env.NOTES_PUBLIC_MEETING_EXPORT!=="true"||!settings.origins.includes(notesOrigin)||
    !validKey(prepareKey)||!validKey(readKey)||prepareKey===readKey)return null;
  const requests=createMongoExportRequests(mongoose.connection.db.collection("meeting_export_requests"));
  await requests.ensureIndex();
  const readApproved=async(owner,proposalId)=>{
    if(!proposalScope(proposalId))return null;
    const response=await signedPost(videoOrigin,readPath,readKey,{owner,proposalId},fetcher,now);
    if(response?.userId!==owner||response.proposalId!==proposalId||!Number.isSafeInteger(response.expiresAt)||response.expiresAt<=now())return null;
    return response;
  };
  const service=createNotesExportConsent({requests,resolveVideoSession:actor=>actor,
    resolveNotesRequest:actor=>actor,readApproved,createOnce:createMongoMeetingNoteWriter({users:UserModel.collection,notes:NoteModel.collection,maxChars:settings.maxLibraryChars,
      ownerObjectId:id=>new mongoose.Types.ObjectId(id),newNoteObjectId:()=>new mongoose.Types.ObjectId()}),notesOrigin,now,lifetimeMs:60000});
  const internal=express.Router();
  internal.post(preparePath,express.raw({type:"application/json",limit:"1kb"}),async(req,res)=>{
    res.set("Cache-Control","no-store");
    try {
      const payload=verifySigned(req,prepareKey,preparePath,now);
      if(!payload||Object.keys(payload).sort().join(",")!=="owner,proposalId")return res.sendStatus(403);
      const approved=await readApproved(payload.owner,payload.proposalId);
      if(!approved)return res.sendStatus(404);
      return res.json(await service.start({userId:payload.owner},payload.proposalId,{expiresAt:approved.expiresAt}));
    }catch{return res.sendStatus(503);}
  });
  return {internal,browser:createNotesExportRouter({service,notesOrigin})};
}
