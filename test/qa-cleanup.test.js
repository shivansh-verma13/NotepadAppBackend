import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {createQaCleanupRouter} from "../routes/qa-cleanup.js";

test("QA cleanup deletes only a password-verified disposable account",async t=>{
  let username="vmqa_012345abcdef",deleted=0,authenticated=true;
  const users={findById:id=>({select:()=>({lean:async()=>id==="owner"?{username,password:"hash"}:null})}),
    deleteOne:async filter=>{assert.deepEqual(filter,{_id:"owner",username,password:"hash"});deleted++;return {deletedCount:1};}};
  const app=express();app.locals.cookieOptions={};app.use(express.json());
  app.use(createQaCleanupRouter({users,authenticate:(_req,res,next)=>{
    if(!authenticated)return res.sendStatus(401);res.locals.jwtData={id:"owner"};next();
  },check:async password=>password==="correct-password"}));
  const server=app.listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));t.after(()=>server.close());
  const post=password=>fetch("http://127.0.0.1:"+server.address().port,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({password})});
  authenticated=false;assert.equal((await post("correct-password")).status,401);
  authenticated=true;assert.equal((await post("wrong-password")).status,403);
  username="real-user";assert.equal((await post("correct-password")).status,403);
  username="vmqa_012345abcdef";assert.equal((await post("correct-password")).status,204);assert.equal(deleted,1);
});
