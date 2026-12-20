import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { createNotesExportRouter } from '../meeting-note/export-consent-route.js';
import { COOKIE_NAME } from '../utils/constants.js';

test('Notes export HTTP uses only the trusted Notes session and its exact write origin', async t=>{
  const calls=[];
  const service={
    preview:async(...args)=>{calls.push(args);return {notesAccount:"fictional-ava",draft:{title:"Fixture",body:"A fictional recap."}};},
    confirm:async(_actor,_proof,consent)=>{if(consent!=="save-this-recap")throw Error("EXPORT_CONSENT_REQUIRED");return {noteId:"fixture"};},
    decline:async()=>({declined:true}),
  };
  const origin="https://notes.example.test";
  const app=express();
  app.use(express.json());
  app.use("/notepad/notes-export",createNotesExportRouter({service,notesOrigin:origin},(req,res,next)=>{
    if(req.get("X-Fixture-Session")!=="valid")return res.sendStatus(401);
    req.signedCookies={[COOKIE_NAME]:"verified-fictional-cookie"};
    res.locals.jwtData={id:"notes-verified-id",username:"fictional-ava"};
    return next();
  }));
  const listener=app.listen(0,"127.0.0.1");
  await once(listener,"listening");
  t.after(()=>{ listener.closeAllConnections(); return new Promise(r=>listener.close(r)); });
  const base="http://127.0.0.1:"+listener.address().port+"/notepad/notes-export/";
  const headers={origin,"X-Notes-Request":"1","X-Fixture-Session":"valid","content-type":"application/json"};
  const post=(path,h={},payload={proof:"fixture-proof",ownerId:"caller-supplied-other-user"})=>fetch(base+path,{method:"POST",headers:{...headers,...h},body:JSON.stringify(payload)});
  assert.equal((await post("preview",{origin:"https://videomeet.example.test"})).status,403);
  assert.equal((await post("preview",{"X-Notes-Request":"0"})).status,403);
  assert.equal((await post("preview",{"X-Fixture-Session":"invalid"})).status,401);
  assert.equal(calls.length,0);
  const valid=await post("preview");
  assert.equal(valid.headers.get("cache-control"),"no-store");
  assert.equal(valid.status,200);
  assert.deepEqual(calls[0][0],{ownerId:"notes-verified-id",sessionId:"verified-fictional-cookie",label:"fictional-ava",writeVerified:true});
  assert.equal(calls[0][1],"fixture-proof");
  assert.equal((await post("confirm")).status,400);
  assert.equal((await post("confirm",{},{proof:"fixture-proof",consent:"save-this-recap"})).status,200);
});
