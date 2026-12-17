import {timingSafeEqual} from "node:crypto";

export const notesOrigin="https://videomeet-notes-rehearsal.onrender.com";
export const videoOrigin="https://videomeet-ai-staging.onrender.com";
export const database="videomeet_notes_rehearsal";
export const videoOwner="fictional-vm-review-owner";
export const aliases=Object.freeze(["fictional-notes-alpha","fictional-notes-beta"]);
export const preparePath="/internal/fictional-notes-v1/notes/prepare";
export const readPath="/internal/fictional-notes-v1/videomeet/read";

export function rehearsalConfig(env=process.env,now=Date.now()){
  if(env.NOTES_REVIEW_ENABLED!=="true")throw new Error("Rehearsal disabled");
  if(env.RENDER_SERVICE_NAME!=="videomeet-notes-rehearsal" || env.RENDER_EXTERNAL_URL!==notesOrigin ||
      !/^srv-[a-z0-9]{16,64}$/.test(env.NOTES_REVIEW_SERVICE_ID??"") ||
      env.RENDER_SERVICE_ID!==env.NOTES_REVIEW_SERVICE_ID)throw new Error("Wrong isolated Render target");
  if(!/^\d{13}$/.test(env.NOTES_REVIEW_EXPIRES_AT??""))throw new Error("Missing rehearsal expiry");
  const deadline=Number(env.NOTES_REVIEW_EXPIRES_AT);
  if(deadline<=now || deadline-now>6*60*60*1000)throw new Error("Invalid rehearsal window");
  const secrets=["NOTES_REVIEW_PREPARE_KEY","NOTES_REVIEW_READ_KEY","NOTES_REVIEW_BROWSER_KEY","JWT_SECRET","COOKIE_SECRET"];
  if(secrets.some(key=>!/^[a-f0-9]{64}$/.test(env[key]??""))||new Set(secrets.map(key=>env[key])).size!==secrets.length) {
    throw new Error("Missing or reused isolated keys");
  }
  const atlasHost=env.NOTES_REVIEW_ATLAS_HOST;
  const uri=env.NOTES_REVIEW_MONGO_URL;
  let parsed;
  try{parsed=new URL(uri);}catch{throw new Error("Invalid isolated Atlas URI");}
  if(!/^[a-z0-9][a-z0-9.-]+\.mongodb\.net$/.test(atlasHost??"")||parsed.protocol!=="mongodb+srv:"||
      parsed.host!==atlasHost||parsed.pathname!=="/"+database||parsed.hash||!parsed.username||!parsed.password||
      [...parsed.searchParams].some(([name,value])=>!((name==="retryWrites"&&value==="true")||
        (name==="w"&&value==="majority")||(name==="authSource"&&value==="admin")))) {
    throw new Error("Wrong isolated Atlas namespace or transport");
  }
  const port=Number(env.PORT||10000);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error("Invalid service port");
  return Object.freeze({deadline,port,uri,prepareKey:env.NOTES_REVIEW_PREPARE_KEY,readKey:env.NOTES_REVIEW_READ_KEY,
    browserKey:env.NOTES_REVIEW_BROWSER_KEY,cookieKey:env.COOKIE_SECRET});
}

export function hostedBoundary(deadline,now=Date.now) {
  return (req,res,next)=>{
    res.set({"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow, noarchive",
      "Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"});
    if(req.get("host")!==new URL(notesOrigin).host || req.get("x-forwarded-proto")!=="https" ||
        now()>=deadline)return res.sendStatus(404);
    return next();
  };
}
export function browserGate(key) {
  const expected=Buffer.from("Basic "+Buffer.from("rehearsal:"+key).toString("base64"));
  return (req,res,next)=>{
    const observed=Buffer.from(req.get("authorization")??"");
    if(observed.length!==expected.length||!timingSafeEqual(observed,expected)) {
      res.set("WWW-Authenticate",'Basic realm="Private Notes rehearsal"');return res.sendStatus(401);
    }
    return next();
  };
}
