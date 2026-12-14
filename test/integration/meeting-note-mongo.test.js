import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createMeetingDelegation} from '../../meeting-note/delegation.js';
import {createMongoMeetingLinkStore} from '../../meeting-note/mongo-link-store.js';
import mongoose from 'mongoose';
import {MongoMemoryServer} from 'mongodb-memory-server';
import {createMongoMeetingNoteWriter} from '../../meeting-note/mongo-writer.js';
import {createMeetingNoteReceiver} from '../../meeting-note/receiver.js';
import {notesMeetingHttpHandler} from '../../meeting-note/http-handler.js';

test('loopback HTTP across independent handler instances: durable Mongo idempotency', {timeout:180000}, async t => {
  const mongod=await MongoMemoryServer.create({instance:{dbName:'meeting_note_fixture'}});
  const left=await mongoose.createConnection(mongod.getUri()).asPromise();
  const right=await mongoose.createConnection(mongod.getUri()).asPromise();
  const ids=[new mongoose.Types.ObjectId(),new mongoose.Types.ObjectId()];
  const users=left.db.collection('users');
  await users.insertMany(ids.map(_id=>({_id,notes:[]})));
  const scope='notes:meeting:create';
  const linkedDraft={proposalId:'fiction-link-mongo',userId:'video-fixture',status:'approved',title:'Fictional field report',body:'Save the approved excerpt.',sources:[]};
  const key=randomBytes(32);
  let consentAvailable=true;
  function issuer(connection){
    return createMeetingDelegation({
      signingKey:key,linkStore:createMongoMeetingLinkStore(connection.db.collection('meetingConsentLinks')),
      consumeConsent:async proof=>{
        if(proof!=='fiction-consent'||!consentAvailable)return null;
        consentAvailable=false;return {scope,videoUserId:linkedDraft.userId,notesOwnerId:String(ids[0])};
      },
      resolveVideoSession:async proof=>proof==='fiction-video-session'?{userId:linkedDraft.userId}:null,
      resolveNotesSession:async proof=>proof==='fiction-notes-session'?{userId:String(ids[0])}:null,
      readApproved:async(_id,p)=>p===linkedDraft.proposalId?linkedDraft:null,
    });
  }
  const services=[issuer(left),issuer(right)];
  async function serve(connection,service){
    const createOnce=createMongoMeetingNoteWriter({users:connection.db.collection('users'),ownerObjectId:id=>new mongoose.Types.ObjectId(id),newNoteObjectId:()=>new mongoose.Types.ObjectId()});
    const receive=createMeetingNoteReceiver({createOnce,notesOrigin:'https://notes.example.test',authorize:async (transport,payload)=>{
      const {delegation}=transport;
      if(delegation.startsWith('v1.'))return service.authorize(transport,payload);
      const idx=['fixture-a','fixture-b'].indexOf(delegation);
      return idx===-1?null:{ownerId:String(ids[idx]),scope:'notes:meeting:create'};
    }});
    const server=createServer(notesMeetingHttpHandler({receive})).listen(0,'127.0.0.1');
    await once(server,'listening');
    return server;
  }
  const servers=await Promise.all([serve(left,services[0]),serve(right,services[1])]);
  t.after(async()=>{await Promise.all(servers.map(s=>new Promise(resolve=>s.close(resolve))));await Promise.all([left.close(),right.close()]);await mongod.stop()});
  const draft={proposalId:'fiction-mongo',title:'Moon lab',body:'Find synthetic telescope',sources:[{meetingId:'fiction',segmentId:'seg1'}]};
  function send(i, body=draft, token='fixture-a'){
    return fetch('http://127.0.0.1:'+servers[i].address().port+'/mcp/create_meeting_note',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','idempotency-key':'meeting-note:v1:'+body.proposalId},body:JSON.stringify(body)});
  }
  assert.equal((await send(0,draft,'invalid')).status,401);
  assert.equal((await users.findOne({_id:ids[0]})).notes.length,0);
  const lost=await send(0);
  assert.equal(lost.status,200);
  await lost.arrayBuffer(); // discard reply after write; a different instance retries below
  const retry=await Promise.all(Array.from({length:12},(_,i)=>send(i%2).then(async r=>{assert.equal(r.status,200);return r.json()})));
  assert.ok(retry.every(r=>r.url===retry[0].url));
  const owner=await users.findOne({_id:ids[0]});
  assert.equal(owner.notes.length,1);
  assert.equal(owner.meetingNoteReceipts.length,1);
  assert.equal(String(owner.notes[0]._id),retry[0].noteId);
  assert.equal(owner.notes.filter(n=>n.content.includes('synthetic telescope')).length,1);
  assert.equal((await send(1,{...draft,body:'Changed'})).status,409);
  const ownedElsewhere=await send(1,draft,'fixture-b');
  assert.equal(ownedElsewhere.status,200);
  assert.notEqual((await ownedElsewhere.json()).noteId,retry[0].noteId);
  await users.updateOne({_id:ids[0]},{$pull:{notes:{_id:owner.notes[0]._id}}});
  assert.notEqual((await send(0)).status,200);
  assert.equal((await users.findOne({_id:ids[0]})).notes.length,0);
  await services[0].link('fiction-consent');
  const token=await services[0].issue('fiction-video-session',linkedDraft.proposalId);
  assert.equal((await send(1,{...linkedDraft,body:'Unapproved content'},token)).status,401);
  assert.equal((await users.findOne({_id:ids[0]})).notes.length,0);
  const linkedSaves=await Promise.all([send(0,linkedDraft,token),send(1,linkedDraft,token)]);
  assert.ok(linkedSaves.every(r=>r.status===200));
  const linkedResults=await Promise.all(linkedSaves.map(r=>r.json()));
  assert.equal(linkedResults[0].url,linkedResults[1].url);
  assert.equal((await users.findOne({_id:ids[0]})).notes.length,1);
  assert.deepEqual(await services[1].unlink('fiction-notes-session',linkedDraft.userId),{revoked:true});
  assert.equal((await send(0,linkedDraft,token)).status,401);
});
