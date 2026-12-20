import express from "express";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {connectToDatabase} from "../../db/connections.js";
import {userRegister,userLogin,userLogout,verifyUser} from "../../controllers/user-controllers.js";
import {getUserNotes} from "../../controllers/note-controllers.js";
import {validate,loginValidator,registerValidator} from "../../utils/validators.js";
import {verifySession} from "../../utils/token-manager.js";
import {createAuthLimiter} from "../../utils/auth-limiter.js";
import {requestBoundary} from "../../utils/request-boundary.js";
import {createMongoExportRequests,createNotesExportConsent} from "../../meeting-note/export-consent.js";
import {createNotesExportRouter} from "../../meeting-note/export-consent-route.js";
import {createMongoMeetingNoteWriter} from "../../meeting-note/mongo-writer.js";
import {aliases,database,hostedBoundary,notesOrigin,rehearsalConfig} from "./policy.mjs";
import {mountAdmission} from "./admission.mjs";
import {mountPrepare,readVideoApproval} from "./transport.mjs";
import {createHandoffTickets,mountTabIntake,mountTabClaim} from "./tab-handoff.mjs";

export async function createRehearsal(config,db,{now=Date.now,fetcher=fetch}={}){
  if(db.databaseName!==database || now()>=config.deadline)throw new Error("Isolated Notes database required");
  const users=db.collection("users");
  const replays=db.collection("meeting_export_replays");
  const scopes=db.collection("meeting_export_scopes");
  const requestRows=db.collection("meeting_export_requests");
  const requests=createMongoExportRequests(requestRows);
  // Exact named collections only. A missing collection may be implicitly
  // created by createIndex under the restricted role. Never enumerate.
  for (const [name,createIndex] of [
    ["users",()=>users.createIndex({username:1},{name:"username_unique",unique:true})],
    ["meeting_export_replays",()=>replays.createIndex({expiresAt:1},{name:"meeting_export_replay_ttl",expireAfterSeconds:0})],
    ["meeting_export_scopes",()=>scopes.createIndex({expiresAt:1},{name:"meeting_export_scope_ttl",expireAfterSeconds:0})],
    ["meeting_export_requests",()=>requests.ensureIndex()],
  ]) {
    try {await createIndex();}
    catch (error) {
      const failure=new Error(error?.code===13?"not authorized for the required index":"required index unavailable");
      failure.rehearsalCollection=name;
      throw failure;
    }
  }
  const keyFor=(owner,id)=>createHash("sha256").update(JSON.stringify([owner,id])).digest("hex");
  const capability=new WeakMap(), active=()=>now()<config.deadline;
  const writer=createMongoMeetingNoteWriter({users,ownerObjectId:id=>new mongoose.Types.ObjectId(id),
    newNoteObjectId:()=>new mongoose.Types.ObjectId()});
  const consent=createNotesExportConsent({notesOrigin,requests,now,deadline:config.deadline,
    resolveVideoSession(session){
      const owner=active()&&capability.get(session);
      if(!owner)return null;
      capability.delete(session);
      return {userId:owner};
    },
    resolveNotesRequest:actor=>active()&&aliases.includes(actor?.label)?actor:null,
    async readApproved(owner,proposalId){
      const row=await scopes.findOne({_id:keyFor(owner,proposalId),expiresAt:{$gt:new Date(now())}});
      if(!row||!active())return null;
      return readVideoApproval({key:config.readKey,deadline:config.deadline,
        payload:{owner,proposalId,recap:row.recap},now,fetcher});
    },
    createOnce(input){
      if(!active())throw new Error("EXPORT_UNAVAILABLE");
      return writer(input);
    },
  });

  const app=express();
  app.disable("x-powered-by");
  app.locals.cookieOptions={signed:true,httpOnly:true,secure:true,sameSite:"lax",path:"/"};
  // The provider health probe may use an internal host and plain proxy connection.
  // No app/write route or runtime identity is exposed here.
  app.get("/health",(_req,res)=>res.set({"Cache-Control":"no-store","X-Robots-Tag":"noindex"}).sendStatus(active()?204:503));
  app.use(hostedBoundary(config.deadline,now));
  mountPrepare(app,{key:config.prepareKey,deadline:config.deadline,now,
    async consume(_id,expiresAt){
      try{await replays.insertOne({_id,expiresAt},{writeConcern:{w:"majority"}});return true;}
      catch(error){if(error?.code===11000)return false;throw error;}
    },
    async prepare({owner,proposalId,recap,senderDeadline}){
      if(!active())return null;
      const proofDeadline=Math.min(config.deadline,senderDeadline??config.deadline);
      if(proofDeadline<=now())return null;
      await scopes.updateOne({_id:keyFor(owner,proposalId)},{
        $setOnInsert:{recap},$max:{expiresAt:new Date(Math.min(proofDeadline,now()+300_000))},
      },{upsert:true,writeConcern:{w:"majority"}});
      const session={};capability.set(session,owner);
      try{return await consent.start(session,proposalId,{expiresAt:proofDeadline});}
      catch(error){if(error?.message==="EXPORT_UNAVAILABLE")return null;throw error;}
      finally{capability.delete(session);}
    },
  });
  const activeTabTickets=createHandoffTickets({deadline:config.deadline,now,async lookupPending(_id,current){
    const row=await requestRows.findOne({_id,state:"pending",expiresAt:{$gt:new Date(current)},ownerId:{$exists:false}},
      {projection:{expiresAt:1},maxTimeMS:2000});
    return row?.expiresAt?.getTime();
  }});
  mountTabIntake(app,{videoOrigin:"https://videomeet-ai-staging.onrender.com",tickets:activeTabTickets,now,
    formParser:express.urlencoded({limit:"192b",extended:false,parameterLimit:1}),
    limiter:createAuthLimiter({limit:24,windowMs:60_000})});
  mountAdmission(app,{key:config.browserKey,deadline:config.deadline,now,
    limiter:createAuthLimiter({limit:20,windowMs:60_000})});
  app.use((_req,res,next)=>{
    res.set("Content-Security-Policy","default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    next();
  });
  const asset=name=>fileURLToPath(new URL(name,import.meta.url));
  app.get("/export/meeting",(_req,res)=>res.sendFile(asset("popup.html")));
  app.get("/rehearsal/popup.js",(_req,res)=>res.sendFile(asset("popup.js")));
  app.get("/notes",(_req,res)=>res.sendFile(asset("popup.html")));
  app.use("/notepad",requestBoundary([notesOrigin]),express.json({limit:"8kb"}),cookieParser(config.cookieKey));
  const limiter=createAuthLimiter({limit:40,windowMs:60_000});
  const alias=(req,res,next)=>aliases.includes(req.body?.username)&&!req.body?.accountId&&typeof req.body?.password==="string"&&req.body.password.length>=12?next():res.sendStatus(403);
  const fictionalSession=(req,res,next)=>verifySession(req,res,error=>error?next(error):
    aliases.includes(res.locals.jwtData?.username)?next():res.sendStatus(403));
  mountTabClaim(app,{notesOrigin,tickets:activeTabTickets,authenticate:fictionalSession});
  app.post("/notepad/user/register",limiter,alias,(req,_res,next)=>{req.body.name=req.body.username;next();},
    validate(registerValidator),userRegister);
  app.post("/notepad/user/login",limiter,alias,validate(loginValidator),userLogin);
  app.post("/notepad/user/logout",userLogout);
  app.get("/notepad/user/auth",fictionalSession,verifyUser);
  app.get("/notepad/notes/all-notes",fictionalSession,getUserNotes);
  app.use("/notepad/notes-export",createNotesExportRouter({service:consent,notesOrigin},fictionalSession));
  app.use((_req,res)=>res.sendStatus(404));
  app.use((_error,_req,res,_next)=>res.sendStatus(503));
  return app;
}

async function main(){
  const config=rehearsalConfig();
  await connectToDatabase(config.uri);
  const app=await createRehearsal(config,mongoose.connection.db);
  const server=app.listen(config.port,"0.0.0.0");
  const close=()=>{server.closeAllConnections();server.close(()=>mongoose.disconnect().finally(()=>process.exit(0)));};
  setTimeout(close,Math.max(0,config.deadline-Date.now())).unref();
  process.once("SIGTERM",close);
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  main().catch(error=>{
    console.error(error?.rehearsalCollection?
      "Private Notes rehearsal index check: "+error.rehearsalCollection+" "+error.message+"." :
      "Private Notes rehearsal did not start.");process.exitCode=1;
    void mongoose.disconnect();});
}
