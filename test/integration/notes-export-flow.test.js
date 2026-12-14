import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";
import { createMongoMeetingNoteWriter } from "../../meeting-note/mongo-writer.js";
import { createMongoExportRequests, createNotesExportConsent } from "../../meeting-note/export-consent.js";

test("real Notes sign-ins and MongoDB: optional export isolates accounts, proves consent and finds one note", {timeout:180000}, async t=>{
  const mongod=await MongoMemoryServer.create({instance:{dbName:"notes_export_fixture"}});
  const secret=process.env.JWT_SECRET;
  process.env.JWT_SECRET=randomBytes(32).toString("hex");
  let server;
  t.after(async()=>{
    if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
    await disconnectFromDatabase();
    await mongod.stop();
    if(secret===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=secret;
  });
  const origin="https://notes.example.test";
  const settings=readConfig({...process.env,NODE_ENV:"test",MONGODB_URL:mongod.getUri(),
    COOKIE_SECRET:randomBytes(32).toString("hex"),FRONTEND_ORIGINS:origin,COOKIE_SAME_SITE:"lax"});
  await connectToDatabase(settings.mongoUrl);
  const db=mongoose.connection.db;
  const requests=createMongoExportRequests(db.collection("fictional_export_requests"));
  await requests.ensureIndex();
  const draft={userId:"fictional-video-ava",proposalId:"fictional-export",status:"approved",
    title:"Fictional design review",body:"Approve the telescope sketch.",sources:[{meetingId:"sample",segmentId:"one"}]};
  const service=createNotesExportConsent({
    requests,notesOrigin:origin,
    resolveVideoSession:async session=>session==="fictional-video-session"?{userId:draft.userId}:null,
    resolveNotesRequest:async actor=>actor,
    readApproved:async(id,proposalId)=>id===draft.userId&&proposalId===draft.proposalId?draft:null,
    createOnce:createMongoMeetingNoteWriter({
      users:db.collection("users"), ownerObjectId:id=>new mongoose.Types.ObjectId(id),
      newNoteObjectId:()=>new mongoose.Types.ObjectId(),
    }),
  });
  server=createApp(settings,{notesExportFixture:{service,notesOrigin:origin}}).listen(0,"127.0.0.1");
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port+"/notepad";
  function req(path,{cookie,body,orig=origin}={}) {
    return fetch(base+path,{method:body===undefined?"GET":"POST",headers:{
      Origin:orig,"X-Notes-Request":"1","Content-Type":"application/json",...(cookie?{Cookie:cookie}:{}),
    },...(body===undefined?{}:{body:JSON.stringify(body)})});
  }
  async function notesAccount(username) {
    const response=await req("/user/register",{body:{name:username,username,password:"fictional-login-password"}});
    assert.equal(response.status,201,await response.clone().text());
    return response.headers.get("set-cookie").split(";")[0];
  }
  const ava=await notesAccount("fictional-ava");
  const bob=await notesAccount("fictional-bob");
  const {proof}=await service.start("fictional-video-session",draft.proposalId);
  const endpoint="/notes-export";
  assert.equal((await req(endpoint+"/preview",{body:{proof}})).status,401);
  assert.equal((await req(endpoint+"/preview",{cookie:ava,body:{proof}})).status,200);
  assert.equal((await req(endpoint+"/preview",{cookie:bob,body:{proof}})).status,410);
  assert.equal((await req(endpoint+"/confirm",{cookie:ava,body:{proof}})).status,400);
  assert.equal((await (await req("/notes/all-notes",{cookie:ava})).json()).userNotes.length,0);
  const requestsDone=await Promise.all(Array.from({length:6},()=>req(endpoint+"/confirm",{cookie:ava,body:{proof,consent:"save-this-recap"}})));
  assert.ok(requestsDone.every(r=>r.status===200));
  const outcomes=await Promise.all(requestsDone.map(r=>r.json()));
  assert.ok(outcomes.every(r=>r.noteId===outcomes[0].noteId&&r.url===outcomes[0].url));
  const library=(await (await req("/notes/all-notes",{cookie:ava})).json()).userNotes;
  assert.equal(library.length,1);
  assert.equal(library[0].title,draft.title);
  assert.equal(library[0].content,draft.body);
  assert.equal((await (await req("/notes/all-notes",{cookie:bob})).json()).userNotes.length,0);
});
