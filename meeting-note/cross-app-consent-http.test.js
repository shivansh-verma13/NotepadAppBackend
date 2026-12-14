import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createNotesExportConsent} from './export-consent.js';
import {createApproveMeetingRecapHandler,APPROVE_RECAP_PATH} from '../../VideoMeetBackend/meeting-note/approve-recap.js';
import {createPrepareMeetingExportHandler,PREPARE_EXPORT_PATH} from '../../VideoMeetBackend/meeting-note/prepare-export.js';

test('independent cookie sessions, popup-style preview, decline and idempotent explicit save through loopback HTTP',async t=>{
  const notesOrigin='https://notes.example.test',videoOrigin='https://video.example.test';
  const proposalId='fictional-recap';
  const recap={userId:'video-user',status:'approved',proposalId,title:'Moonlab',body:'Reserve fictional telescope',sources:[{meetingId:'moon',segmentId:'s1'}]};
  const requests=new Map(),notes=new Map(),approvals=new Map();
  const resolveVideoSession=req=>req.headers.cookie==='video-session=v'?{userId:'video-user'}:null;
  const actorMatch=(row,actor)=>row.ownerId===actor.ownerId&&row.notesSession===actor.notesSession;
  const active=(id,now)=>requests.get(id)?.expiresAt>now?requests.get(id):null;
  const consent=createNotesExportConsent({notesOrigin,resolveVideoSession,
    resolveNotesRequest(req){
      if(req.headers.origin!==notesOrigin||req.headers['x-notes-request']!=='1')return null;
      const map={'notes-session=n':['notes-owner','notes-id','Fictional Notes account'],'notes-session=other':['other-owner','other-id','Other Notes account']};
      const actor=map[req.headers.cookie];if(actor)return {ownerId:actor[0],sessionId:actor[1],label:actor[2],writeVerified:true};
    },
    readApproved:(owner,id)=>approvals.get(JSON.stringify([owner,id])),
    requests:{
      create:r=>requests.set(r._id,r),
      bindIfActive(id,actor,now){const r=active(id,now);if(!r||r.ownerId&&!actorMatch(r,actor))return null;Object.assign(r,{ownerId:actor.ownerId,notesSession:actor.notesSession});return r;},
      approveIfBound(id,actor,now){const r=active(id,now);if(!r||!actorMatch(r,actor))return null;r.state='approved';return r;},
      declineIfPending(id,actor,now){const r=active(id,now);return !!(r&&actorMatch(r,actor)&&r.state==='pending'&&requests.delete(id));}
    },
    createOnce({ownerId,key,digest,draft}){
      const pk=JSON.stringify([ownerId,key]), prior=notes.get(pk);
      if(prior){assert.equal(prior.digest,digest);return prior;}
      const row={id:'fiction-note',ownerId,digest,draft};notes.set(pk,row);return row;
    }});
  const approve=createApproveMeetingRecapHandler({videoOrigin,resolveVideoSession,newProposalId:()=>proposalId,
    verifyEvidence:(actor,sources)=>actor.userId===recap.userId&&sources.every(s=>s.meetingId==='moon'&&s.segmentId==='s1'),
    saveApproved:row=>approvals.set(JSON.stringify([row.userId,row.proposalId]),row)});
  const prepare=createPrepareMeetingExportHandler({videoOrigin,notesOrigin,startExport:(req,id)=>consent.start(req,id)});
  const vid=createServer((req,res)=>(req.url===APPROVE_RECAP_PATH?approve:prepare)(req,res)).listen(0,'127.0.0.1');
  // Notes endpoint shim is test-only; the real coordinator is used, identity and storage are fixture adapters.
  const not=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    try{
      const body=JSON.parse(Buffer.concat(chunks).toString());
      const action=req.url.replace('/notepad/notes-export/','');
      if(req.method!=='POST'||!['preview','confirm','decline'].includes(action)){res.writeHead(404);return res.end();}
      const out=await consent[action](req,body.proof,body.consent);
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(out));
    }catch(e){res.writeHead(e.message==='NOTES_SIGN_IN_REQUIRED'?401:e.message==='EXPORT_CONSENT_REQUIRED'?400:410);res.end();}
  }).listen(0,'127.0.0.1');
  t.after(()=>Promise.all([vid,not].map(s=>new Promise(resolve=>s.close(resolve)))));
  await Promise.all([once(vid,'listening'),once(not,'listening')]);
  const post=(server,path,headers,body)=>fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
  const prep=(cookie,origin=videoOrigin)=>post(vid,PREPARE_EXPORT_PATH,{cookie,origin,'x-videomeet-request':'1'},{proposalId});
  const act=(name,body,cookie='notes-session=n')=>post(not,'/notepad/notes-export/'+name,{cookie,origin:notesOrigin,'x-notes-request':'1'},body);
  assert.equal((await prep('video-session=v',notesOrigin)).status,403);
  assert.equal((await prep('notes-session=n')).status,401);
  assert.equal((await prep('video-session=v')).status,404);
  const draft={title:recap.title,body:recap.body,sources:recap.sources,tasks:['Assign fictional coordinator']};
  const approveDraft=(body,cookie='video-session=v')=>post(vid,APPROVE_RECAP_PATH,{cookie,origin:videoOrigin,'x-videomeet-request':'1'},body);
  assert.equal((await approveDraft(draft,'notes-session=n')).status,401);
  assert.equal((await approveDraft({...draft,status:'approved'})).status,400);
  assert.equal((await approveDraft({...draft,sources:[{meetingId:'unowned',segmentId:'s1'}]})).status,403);
  const approved=await approveDraft(draft);
  assert.equal(approved.status,201);
  assert.deepEqual(await approved.json(),{proposalId});
  assert.deepEqual([...approvals.values()][0].tasks,draft.tasks);
  assert.equal([...approvals.values()][0].body,draft.body);
  const started=await prep('video-session=v');assert.equal(started.status,200);
  let {proof,consentUrl}=await started.json();
  assert.equal(consentUrl,notesOrigin+'/export/meeting');
  assert.ok(!consentUrl.includes(proof));
  assert.equal((await act('preview',{proof},'video-session=v')).status,401);
  const preview=await (await act('preview',{proof})).json();
  assert.equal(preview.notesAccount,'Fictional Notes account');
  assert.equal(preview.draft.body,recap.body);
  assert.equal(notes.size,0);
  assert.equal((await act('confirm',{proof},'notes-session=n')).status,400);
  assert.equal((await act('confirm',{proof,consent:'save-this-recap'},'notes-session=other')).status,410);
  assert.equal((await (await act('decline',{proof})).json()).declined,true);
  assert.equal(notes.size,0);
  ({proof}=await (await prep('video-session=v')).json());
  assert.equal((await act('preview',{proof})).status,200);
  const confirm={proof,consent:'save-this-recap'};
  const dropped=await act('confirm',confirm);assert.equal(dropped.status,200);await dropped.arrayBuffer();
  const repeat=await Promise.all(Array.from({length:8},()=>act('confirm',confirm).then(r=>r.json())));
  assert.equal(notes.size,1);
  assert.ok(repeat.every(r=>r.url===notesOrigin+'/notes?note=fiction-note'));
  const note=[...notes.values()][0];
  assert.equal(note.ownerId,'notes-owner');
  assert.equal(note.draft.body,recap.body);
});
