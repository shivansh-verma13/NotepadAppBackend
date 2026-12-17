import { Router } from "express";
import { COOKIE_NAME } from "../utils/constants.js";
import { verifySession } from "../utils/token-manager.js";
import { WRITE_HEADER } from "../utils/request-boundary.js";

const failure = {
  NOTES_SIGN_IN_REQUIRED: [401,"Sign in to Notes to continue."],
  EXPORT_UNAVAILABLE: [410,"This recap can no longer be opened. Start again from VideoMeet."],
  EXPORT_CONSENT_REQUIRED: [400,"Confirm that you want to save this recap."],
  IDEMPOTENCY_CONFLICT: [409,"A different copy of this recap is already saved."],
  NOTE_NO_LONGER_AVAILABLE: [410,"This saved note is no longer available."],
};

export function createNotesExportRouter({service,notesOrigin}, authenticate=verifySession) {
  const router=Router();
  // Ordinary Notes writes already pass the signed /notepad proxy and shared request boundary.
  // Also pin this route to the Notes origin, not other origins allowed for different features.
  router.use((req,res,next)=>{
    res.set("Cache-Control","no-store");
    if (req.method!=="POST")return res.sendStatus(404);
    if(req.get("Origin")!==notesOrigin||req.get(WRITE_HEADER)!=="1")return res.sendStatus(403);
    if(!req.is("application/json"))return res.sendStatus(415);
    return next();
  });
  router.use(authenticate);
  const call=(operation)=>async(req,res)=>{
    const identity={
      ownerId:res.locals.jwtData?.id,sessionId:req.signedCookies?.[COOKIE_NAME],
      label:res.locals.jwtData?.username||res.locals.sessionName,writeVerified:true,
    };
    try {
      const result=await service[operation](identity,req.body?.proof,req.body?.consent);
      return res.status(200).json(result);
    } catch(e) {
      const [code,message] = Object.hasOwn(failure,e?.message)?failure[e.message]:[500,"Could not process the recap."];
      return res.status(code).json({message});
    }
  };
  for(const method of ["preview","confirm","decline"])router.post("/"+method,call(method));
  return router;
}
