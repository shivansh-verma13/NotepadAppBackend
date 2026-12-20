import {createHash,createHmac,randomUUID} from "node:crypto";
import {proxyBoundary} from "../../utils/proxy-boundary.js";
import {preparePath,readPath,videoOrigin,videoOwner} from "./policy.mjs";

const sha=value=>createHash("sha256").update(value).digest("hex");
const validId=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(value);
const has=(value,fields)=>value&&typeof value==="object"&&!Array.isArray(value)&&
  fields.every(field=>Object.hasOwn(value,field))&&Object.keys(value).length===fields.length;
function validated(input) {
  if(!has(input,["owner","proposalId","recap"])||input.owner!==videoOwner||
      !has(input.recap,["roomId","epoch","revision"])||!validId(input.recap.roomId)||!validId(input.recap.epoch)||
      !Number.isSafeInteger(input.recap.revision)||input.recap.revision<0)return null;
  const {owner,proposalId,recap:{roomId,epoch,revision}}=input;
  const recap={roomId,epoch,revision};
  return proposalId===sha(JSON.stringify(["fictional-export-v1",owner,recap]))?{owner,proposalId,recap}:null;
}

export function mountPrepare(app,{key,consume,prepare,deadline,now=Date.now}){
  app.post(preparePath,(req,res,next)=>{
    if(req.get("X-Notes-Client-IP")!=="127.0.0.1"||!req.is("application/json"))return res.sendStatus(403);
    return proxyBoundary(key,now)(req,res,next);
  },async(req,res)=>{
    try{
      const match=/^\?nonce=([a-f0-9-]{36})&digest=([a-f0-9]{64})$/.exec(req.originalUrl.slice(preparePath.length));
      const time=Number(req.get("X-Notes-Proxy-Time"));
      if(!match||Math.abs(time-now())>=4000)return res.sendStatus(403);
      const parts=[];let size=0;
      for await(const part of req){size+=part.length;if(size>1024)return res.sendStatus(413);parts.push(part);}
      const raw=Buffer.concat(parts);
      if(sha(raw)!==match[2])return res.sendStatus(403);
      let payload,senderDeadline;
      try{
        const parsed=JSON.parse(raw.toString("utf8"));
        if(!parsed||Array.isArray(parsed)||typeof parsed!=="object")return res.sendStatus(400);
        const {senderDeadline:bound,...scope}=parsed;
        payload=validated(scope);
        if(bound!==undefined){
          const current=now();
          if(!Number.isSafeInteger(bound)||bound<=current||bound>current+600000)return res.sendStatus(400);
          senderDeadline=bound;
        }
      }catch{return res.sendStatus(400);}
      if(!payload)return res.sendStatus(400);
      if(Math.abs(time-now())>=4000||now()>=deadline||
          !await consume(sha("notes-review/prepare/"+match[1]),new Date(time+4000)))return res.sendStatus(403);
      const result=await prepare(senderDeadline===undefined?payload:{...payload,senderDeadline});
      return result&&now()<deadline?res.json(result):res.sendStatus(404);
    }catch{return res.sendStatus(503);}
  });
}

export async function readVideoApproval({key,deadline,payload,now=Date.now,fetcher=fetch}){
  if(!validated(payload)||now()>=deadline)return null;
  const body=JSON.stringify(payload), time=String(now()), ip="127.0.0.1";
  const path=readPath+"?nonce="+randomUUID()+"&digest="+sha(body);
  const signature=createHmac("sha256",key).update(JSON.stringify([time,ip,"POST",path])).digest("hex");
  const response=await fetcher(videoOrigin+path,{method:"POST",redirect:"error",signal:AbortSignal.timeout(3000),
    headers:{"content-type":"application/json","x-notes-proxy-time":time,"x-notes-client-ip":ip,
      "x-notes-proxy-signature":signature},body});
  if(!response.ok||now()>=deadline)return null;
  const result=await response.json();
  return result?.userId===payload.owner && result.proposalId===payload.proposalId &&
    result.recap?.roomId===payload.recap.roomId && result.recap.epoch===payload.recap.epoch &&
    result.recap.revision===payload.recap.revision ? result:null;
}
