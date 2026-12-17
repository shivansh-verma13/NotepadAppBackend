import express from "express";
import {createHmac,randomBytes,timingSafeEqual} from "node:crypto";
import {browserGate,notesOrigin} from "./policy.mjs";

const cookie="__Host-notes_review_admission";
const path="/rehearsal/admission";
const landing="/export/meeting";
const lifetime=30*60*1000;
const form=(message="")=>`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Unlock private Notes rehearsal</title></head><body><main><h1>Unlock private Notes rehearsal</h1>
<p>This unlocks only the fictional rehearsal. You still sign in separately to Notes before saving.</p>
${message ? '<p role="status">'+message+'</p>' : ""}
<form method="post" action="${path}" autocomplete="off">
<label>Private rehearsal access code <input name="code" type="password" autocomplete="off"
  required minlength="64" maxlength="64" spellcheck="false"></label>
<button type="submit">Unlock rehearsal</button></form></main></body></html>`;

function same(a,b) {
  if(typeof a!=="string")return false;
  const left=Buffer.from(a),right=Buffer.from(b);
  return left.length===right.length&&timingSafeEqual(left,right);
}

export function mountAdmission(app,{key,deadline,now=Date.now,limiter=(_req,_res,next)=>next()}){
  const sign=payload=>createHmac("sha256",key).update(JSON.stringify(["private-notes-browser-admission-v1",notesOrigin,deadline,payload])).digest("base64url");
  function valid(req) {
    const cookies=(req.get("cookie")??"").split(";").map(field=>field.trim()).filter(field=>field.startsWith(cookie+"="));
    if(cookies.length!==1)return false;
    const encoded=cookies[0].slice(cookie.length+1);
    const match=/^(\d{13}\.[A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(encoded);
    if(!match)return false;
    const [,payload,signature]=match,exp=Number(payload.slice(0,13)),current=now();
    return exp>current&&exp<=deadline&&exp-current<=lifetime&&same(signature,sign(payload));
  }
  const security=(_req,res,next)=>{
    // The form never embeds the key or any proof, has no script, and cannot be framed.
    res.set({"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Frame-Options":"DENY",
      "Content-Security-Policy":"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
    next();
  };
  app.get(path,security,(req,res)=>{
    if(req.originalUrl!==path||now()>=deadline)return res.sendStatus(404);
    if(valid(req))return res.redirect(303,landing);
    return res.type("html").send(form());
  });
  app.post(path,security,(req,res,next)=>{
    if(req.originalUrl!==path||req.get("Origin")!==notesOrigin||now()>=deadline||
       !req.is("application/x-www-form-urlencoded"))return res.sendStatus(403);
    return next();
  },limiter,express.urlencoded({limit:"256b",extended:false,parameterLimit:2}),(req,res)=>{
    const input=req.body;
    if(!input||Object.keys(input).length!==1||typeof input.code!=="string"||
        !/^[a-f0-9]{64}$/.test(input.code)||!same(input.code,key)) {
      return res.status(401).type("html").send(form("The access code was not accepted."));
    }
    const current=now(),expiresAt=Math.min(deadline,current+lifetime);
    if(expiresAt<=current)return res.sendStatus(403);
    const payload=expiresAt+"."+randomBytes(16).toString("base64url");
    res.cookie(cookie,payload+"."+sign(payload),{httpOnly:true,secure:true,sameSite:"lax",path:"/",expires:new Date(expiresAt)});
    return res.redirect(303,landing);
  });
  const basic=browserGate(key);
  app.use((req,res,next)=>{
    if(now()>=deadline)return res.sendStatus(404);
    if(valid(req))return next();
    if(req.method==="GET"&&(req.path===landing||req.path==="/notes"))return res.redirect(303,path);
    if(req.get("Authorization"))return basic(req,res,next);
    return res.sendStatus(401);
  });
}
