// Transport only. It cannot sign in, approve, preview or save a note.
import {createHash, randomBytes} from 'node:crypto';

const token=/^[A-Za-z0-9_-]{43}$/;
const ttl=120_000, cap=32;
export const intakePath='/rehearsal/receive-recap';
export const claimPath='/notepad/rehearsal/claim-recap';
const cookie='__Host-vm_notes_handoff';
const cookieOptions={httpOnly:true,secure:true,sameSite:'lax',path:'/'};
const hash=value=>createHash('sha256').update(value).digest('hex');

export function createHandoffTickets({deadline,lookupPending,now=Date.now,make=()=>randomBytes(32).toString('base64url')}={}){
  if(!Number.isSafeInteger(deadline)||typeof lookupPending!=='function')throw Error('Missing private handoff scope');
  const byTicket=new Map(), once=new Map();
  const purge=()=>{
    const t=now();
    for(const [id,entry] of byTicket)if(entry.expiresAt<=t)byTicket.delete(id);
    for(const [id,end] of once)if(end<=t)once.delete(id);
  };
  async function issue(proof){
    purge();
    if(typeof proof!=='string'||!token.test(proof)||now()>=deadline||once.size>=cap)return null;
    const id=hash(proof);
    if(once.has(id))return null;
    const end=await lookupPending(id,now());
    const t=now();
    // Recheck after I/O: concurrent requests can't mint two tickets for a proof.
    if(!Number.isSafeInteger(end)||end<=t||t>=deadline||once.size>=cap||once.has(id))return null;
    const ticket=make(), expiresAt=Math.min(deadline,end,t+ttl);
    if(typeof ticket!=='string'||!token.test(ticket)||byTicket.has(hash(ticket)))return null;
    once.set(id,Math.min(deadline,end));
    byTicket.set(hash(ticket),{proof,expiresAt});
    return {ticket,expiresAt};
  }
  const entryFor=t=>typeof t==='string'&&token.test(t)?byTicket.get(hash(t)):null;
  return Object.freeze({issue,has(t){purge();return Boolean(entryFor(t));},claim(t){
    purge();const entry=entryFor(t);if(!entry)return null;
    byTicket.delete(hash(t));return entry.proof;
  }});
}
export function mountTabIntake(app,{videoOrigin,tickets,formParser,limiter,now=Date.now}){
  app.post(intakePath,(req,res,next)=>{
    if(req.originalUrl!==intakePath||req.get('Origin')!==videoOrigin||req.get('Sec-Fetch-Mode')!=='navigate'||
      req.get('Sec-Fetch-Dest')!=='document'||!req.is('application/x-www-form-urlencoded'))return res.sendStatus(403);
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    return next();
  },limiter,formParser,async(req,res)=>{
    if(!req.body||Object.keys(req.body).length!==1||typeof req.body.proof!=='string')return res.sendStatus(400);
    const issue=await tickets.issue(req.body.proof);
    if(!issue||issue.expiresAt<=now())return res.sendStatus(410);
    res.cookie(cookie,issue.ticket,{...cookieOptions,expires:new Date(issue.expiresAt)});
    return res.redirect(303,'/export/meeting');
  });
}
export function mountTabClaim(app,{notesOrigin,tickets,authenticate}){
  const ticket=req=>{
    const vals=(req.get('Cookie')??'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookie+'='));
    return vals.length===1?vals[0].slice(cookie.length+1):null;
  };
  app.post(claimPath,(req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.originalUrl!==claimPath||req.get('Origin')!==notesOrigin||req.get('X-Notes-Request')!=='1'||
      !req.is('application/json'))return res.sendStatus(403);
    if(!req.body||Object.keys(req.body).length!==0)return res.sendStatus(400);
    if(!tickets.has(ticket(req)))return res.sendStatus(404);
    return next();
  },authenticate,(req,res)=>{
    const proof=tickets.claim(ticket(req));
    res.clearCookie(cookie,cookieOptions);
    return proof?res.json({proof}):res.sendStatus(410);
  });
}
