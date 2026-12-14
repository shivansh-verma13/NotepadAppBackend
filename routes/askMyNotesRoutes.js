import express from "express";
import {verifySession} from "../utils/token-manager.js";

const ownsShape = (body,fields) => body && !Array.isArray(body) && typeof body==="object" &&
  Object.keys(body).length===fields.length && fields.every(k=>Object.hasOwn(body,k));
const validId = v => typeof v==="string" && v.length > 0 && v.length <=128;

// Explicit non-production pilot; no save endpoint. createApp mounts this only with a fixture.
export function createAskMyNotesRouter({service, catalog, eligible}) {
  const router=express.Router(), active=new Set();
  router.use((_req,res,next)=>{res.set("Cache-Control","no-store");next();});
  router.use(verifySession);
  router.use(async (_req,res,next)=>{
    const owner=res.locals.jwtData.id.toLowerCase();
    try {
      if (!await eligible(owner)) return res.status(404).json({status:"unavailable"});
      next();
    } catch {res.status(503).json({status:"unavailable"});}
  });
  const dispatch = (operation,{optedIn=true}={}) => async (req,res)=>{
    const owner=res.locals.jwtData.id.toLowerCase();
    if (active.has(owner) || active.size>=8) return res.status(429).json({status:"busy"});
    active.add(owner);
    try {
      if (optedIn && !await catalog.state.allowed(owner)) return res.status(403).json({status:"opt-in-required"});
      await operation(req,res,owner);
    } catch {if (!res.headersSent && !res.destroyed) res.status(503).json({status:"unavailable"});}
    finally {active.delete(owner);}
  };

  router.get("/status",dispatch(async (_req,res,owner)=>{
    res.json({enabled:await catalog.state.allowed(owner)});
  },{optedIn:false}));
  router.post("/consent",dispatch(async ({body},res,owner)=>{
    if (!ownsShape(body,["enabled"]) || typeof body.enabled!=="boolean") return res.status(400).json({status:"invalid-input"});
    await catalog.setOptIn(owner,body.enabled);
    return res.json({enabled:body.enabled});
  },{optedIn:false}));
  for (const intent of ["search","draft"]) {
    router.post("/"+intent,dispatch(async ({body},res,owner)=>{
      if (!ownsShape(body,["query"]) || typeof body.query!=="string" || !body.query.trim() || body.query.length>1000) return res.status(400).json({status:"invalid-input"});
      return res.json(intent==="search" ? {hits:await service.retrieve(owner,body.query)} : {draft:await service.propose(owner,body.query)});
    }));
  }
  router.post("/citation",dispatch(async ({body},res,owner)=>{
    if (!ownsShape(body,["type","noteId","revision","chunkId"]) || body.type!=="noteRevision" ||
        !validId(body.noteId) || !validId(body.chunkId) || !Number.isSafeInteger(body.revision) || body.revision<0) return res.status(400).json({status:"invalid-input"});
    const source=await service.citation(owner,body);
    return source ? res.json({source}) : res.status(404).json({status:"unavailable"});
  }));
  return router;
}
