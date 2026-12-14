import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createMeetingNoteTool} from '../../VideoMeetBackend/meeting-note/create-meeting-note.js';
import {notesHttpTransport} from '../../VideoMeetBackend/meeting-note/notes-http.js';
import {createMeetingNoteReceiver} from './receiver.js';
import {notesMeetingHttpHandler} from './http-handler.js';

test('local HTTP rejects wrong delegation and replay survives a dropped reply',async t=>{
  const rows=new Map();
  const receive=createMeetingNoteReceiver({notesOrigin:'https://notes.example.test',
    authorize:async ({delegation})=>delegation==='fictional-delegation'?{ownerId:'fixture-owner',scope:'notes:meeting:create'}:null,
    createOnce:async ({ownerId,key,digest,draft})=>{
      const k=JSON.stringify([ownerId,key]); const old=rows.get(k);
      if(old&&old.digest!==digest)throw new Error('IDEMPOTENCY_CONFLICT');
      if(old)return old;
      const row={id:'fixture-note',digest,draft};rows.set(k,row);return row;
    }});
  const server=createServer(notesMeetingHttpHandler({receive})).listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  const endpoint='http://127.0.0.1:'+server.address().port+'/mcp/create_meeting_note';
  let proposal={proposalId:'meeting-fixture',status:'approved',userId:'fixture-owner',title:'Fictional recap',body:'Telescope booking',sources:[{meetingId:'fiction-1',segmentId:'s-2'}]};
  let delegation='invalid-delegation',drop=false;
  const call=createMeetingNoteTool({loadApproved:async()=>proposal,sendToNotes:notesHttpTransport({endpoint,getDelegation:async()=>delegation,
    fetchImpl:async (...args)=>{const r=await fetch(...args);if(drop){drop=false;await r.text();throw new Error('DROPPED_REPLY');}return r;}})});
  const args={proposalId:proposal.proposalId},actor={userId:'fixture-owner'};
  await assert.rejects(call(args,actor),/NOTES_HTTP_401/);
  assert.equal(rows.size,0);
  delegation='fictional-delegation';drop=true;
  await assert.rejects(call(args,actor),/DROPPED_REPLY/);
  const retry=await Promise.all(Array.from({length:8},()=>call(args,actor)));
  assert.equal(rows.size,1);
  assert.ok(retry.every(result=>result.url==='https://notes.example.test/notes?note=fixture-note'));
  assert.equal([...rows.values()][0].draft.body,'Telescope booking');
  proposal={...proposal,body:'Modified recap'};
  await assert.rejects(call(args,actor),/NOTES_HTTP_409/);
});
