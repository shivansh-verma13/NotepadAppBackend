import {createHash,createHmac,randomBytes,randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {request as httpRequest} from "node:http";
import {once} from "node:events";
import test from "node:test";
import express from "express";
import {database,hostedBoundary,notesOrigin,preparePath,rehearsalConfig,videoOrigin,videoOwner} from "../staging/notes-review/policy.mjs";
import {mountPrepare,readVideoApproval} from "../staging/notes-review/transport.mjs";
import {createNotesExportConsent} from "../meeting-note/export-consent.js";

const now=Date.UTC(2026,11,17);
const secret=()=>randomBytes(32).toString("hex");
const sha=value=>createHash("sha256").update(value).digest("hex");
const fixtureAtlasHost="fixture.example.mongodb.net";
function fixtureMongoUrl(){
  // Parser-only test. Generate throwaway authentication data in memory; never connect.
  const url=new URL("mongodb+srv://"+fixtureAtlasHost+"/"+database);
  url.username="fixture";
  url.password=secret();
  return url.href;
}
const good=()=>({NOTES_REVIEW_ENABLED:"true",RENDER_SERVICE_NAME:"videomeet-notes-rehearsal",RENDER_EXTERNAL_URL:notesOrigin,
  NOTES_REVIEW_SERVICE_ID:"srv-abcdefghijklmnop",RENDER_SERVICE_ID:"srv-abcdefghijklmnop",
  NOTES_REVIEW_EXPIRES_AT:String(now+9000),NOTES_REVIEW_ATLAS_HOST:fixtureAtlasHost,
  NOTES_REVIEW_MONGO_URL:fixtureMongoUrl(),
  NOTES_REVIEW_PREPARE_KEY:secret(),NOTES_REVIEW_READ_KEY:secret(),NOTES_REVIEW_BROWSER_KEY:secret(),
  JWT_SECRET:secret(),COOKIE_SECRET:secret()});
test("the staging launcher refuses missing enablement, wrong service identity, unsafe Mongo, key reuse and expiry",()=>{
  const env=good();
  assert.equal(rehearsalConfig(env,now).deadline,now+9000);
  for(const patch of [{NOTES_REVIEW_ENABLED:undefined},{NOTES_REVIEW_SERVICE_ID:undefined},
    {RENDER_SERVICE_ID:"srv-xxxxxxxxxxxxxxxx"},{RENDER_EXTERNAL_URL:"https://notepadapp.onrender.com"},
    {NOTES_REVIEW_EXPIRES_AT:String(now)},{NOTES_REVIEW_EXPIRES_AT:String(now+22_000_000)},
    {NOTES_REVIEW_MONGO_URL:env.NOTES_REVIEW_MONGO_URL+"?tls=false"},
    {NOTES_REVIEW_MONGO_URL:env.NOTES_REVIEW_MONGO_URL.replace(database,"production")},
    {NOTES_REVIEW_MONGO_URL:env.NOTES_REVIEW_MONGO_URL.replace("fixture.example","other.example")},
    {JWT_SECRET:env.COOKIE_SECRET}])assert.throws(()=>rehearsalConfig({...env,...patch},now));
});
test("host, deadline, exact canonical revision and signed nonce are enforced before prepare",async t=>{
  let calls=0,tick=now;
  const claims=new Set(),key=secret(), recap={roomId:"room",epoch:"epoch",revision:2}, owner=videoOwner;
  const proposalId=sha(JSON.stringify(["fictional-export-v1",owner,recap]));
  const payload={owner,proposalId,recap};
  const candidate={...payload,userId:owner,status:"approved"};
  const app=express();
  app.use(hostedBoundary(now+10_000,()=>tick));
  mountPrepare(app,{key,deadline:now+10_000,now:()=>tick,
    consume:id=>{if(claims.has(id))return false;claims.add(id);return true;},
    prepare:input=>{calls++;assert.deepEqual(input,payload);return {fictional:true};}});
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port;
  const request=(input=payload,time=String(now))=>{
    const body=JSON.stringify(input), path=preparePath+"?nonce="+randomUUID()+"&digest="+sha(body), ip="127.0.0.1";
    const signature=createHmac("sha256",key).update(JSON.stringify([time,ip,"POST",path])).digest("hex");
    return {url:base+path, options:{method:"POST",body,headers:{Host:new URL(notesOrigin).host,
      "X-Forwarded-Proto":"https","Content-Type":"application/json","X-Notes-Client-IP":ip,
      "X-Notes-Proxy-Time":time,"X-Notes-Proxy-Signature":signature}}};
  };
  function send({url,options}){
    return new Promise((resolve,reject)=>{
      const req=httpRequest(url,options,response=>{response.resume();resolve(response.statusCode);});
      req.on("error",reject);req.end(options.body);
    });
  }
  const wrongHost=request();wrongHost.options.headers.Host="notepadapp.onrender.com";assert.equal(await send(wrongHost),404);
  const modified=request();modified.options.body+=" ";assert.equal(await send(modified),403);
  assert.equal(await send(request({...payload,recap:{...recap,revision:3}})),400);
  assert.equal(await send(request({...payload,owner:"different-owner"})),400);
  assert.equal(await send(request(payload,String(now-4100))),403);
  const duplicate=request();
  assert.deepEqual((await Promise.all([send(duplicate),send(duplicate)])).sort(),[200,403]);
  assert.equal(calls,1);
  const approved=await readVideoApproval({key,deadline:now+10_000,payload,now:()=>tick,
    fetcher:async(url,options)=>{
      assert.equal(new URL(url).origin,videoOrigin);
      assert.equal(options.redirect,"error");
      return new Response(JSON.stringify(candidate));
    }});
  assert.equal(approved.userId,owner);
  tick=now+10_000;
  assert.equal(await send(request()),404);
  assert.equal(await readVideoApproval({key,deadline:tick,payload,now:()=>tick,fetcher:()=>assert.fail()}),null);
});

test("a one-off Notes proof cannot outlast the shared rehearsal window",async()=>{
  let current=now;
  const cap=current+1000;
  let row;
  const service=createNotesExportConsent({notesOrigin,deadline:cap,now:()=>current,
    resolveVideoSession:async()=>({userId:"fixture-owner"}),resolveNotesRequest:async()=>null,
    readApproved:async(userId,proposalId)=>({userId,proposalId,status:"approved",title:"Fictional",body:"Example",sources:[]}),
    createOnce:async()=>assert.fail("Preparing must not save"),requests:{create:pending=>{row=pending;}}});
  const started=await service.start({},"fictional-proposal");
  assert.equal(started.expiresAt,cap);
  assert.equal(row.expiresAt.getTime(),cap);
  assert.equal(row._id.length,64);
  assert.equal(started.proof.length,43);
  current=cap;
  await assert.rejects(service.start({},"fictional-proposal"),/EXPORT_UNAVAILABLE/);
});
