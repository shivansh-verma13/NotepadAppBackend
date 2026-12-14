import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createMeetingNoteTool} from '../../VideoMeetBackend/meeting-note/create-meeting-note.js';
import {createMeetingNoteReceiver} from './receiver.js';

test('approved fictional draft survives lost reply, concurrent retries and owner checks', async () => {
  const rows = new Map();
  const proposal = {userId:'owner-a',proposalId:'sample-0001',status:'approved',title:'Moonbase kickoff',body:'Reserve the fictional telescope',sources:[{meetingId:'moon-meet',segmentId:'s1'}]};
  const receive = createMeetingNoteReceiver({
    notesOrigin:'https://notes.example.test',
    authorize:async t=>t.fixtureCredential==='owner-a-token'?{ownerId:'owner-a',scope:'notes:meeting:create'}:null,
    createOnce:async args=>{
      const k=JSON.stringify([args.ownerId,args.key]);
      const prior=rows.get(k);
      if(prior?.digest!==undefined && prior.digest!==args.digest) throw new Error('IDEMPOTENCY_CONFLICT');
      if(prior) return prior;
      const row={...args,id:'note-001'}; rows.set(k,row); return row;
    }
  });
  let loseReply=true;
  const call=createMeetingNoteTool({
    loadApproved:async (_owner,id)=>id===proposal.proposalId?proposal:null,
    sendToNotes:async (payload,transport)=>{
      const result=await receive(payload,{idempotencyKey:transport.idempotencyKey,fixtureCredential:'owner-a-token'});
      if(loseReply){loseReply=false;throw new Error('LOST_REPLY')}
      return result;
    }
  });
  const args={proposalId:proposal.proposalId};
  await assert.rejects(call(args,{}),/AUTH_REQUIRED/);
  await assert.rejects(call(args,{userId:'owner-b'}),/APPROVAL_REQUIRED/);
  await assert.rejects(receive(proposal,{idempotencyKey:'meeting-note:v1:'+proposal.proposalId}),/AUTH_REQUIRED/);
  await assert.rejects(call(args,{userId:'owner-a'}),/LOST_REPLY/);
  const results=await Promise.all(Array.from({length:8},()=>call(args,{userId:'owner-a'})));
  assert.equal(rows.size,1);
  assert.ok(results.every(r=>r.noteId==='note-001'&&r.url===results[0].url));
  const url=new URL(results[0].url);
  const ownedRows=[...rows.values()].filter(r=>r.ownerId==='owner-a');
  assert.equal(url.pathname,'/notes');
  assert.equal(ownedRows.find(r=>r.id===url.searchParams.get('note')).draft.title,'Moonbase kickoff');
  assert.equal(ownedRows.filter(r=>r.draft.body.includes('fictional telescope')).length,1);
  proposal.body='changed draft';
  await assert.rejects(call(args,{userId:'owner-a'}),/IDEMPOTENCY_CONFLICT/);
});