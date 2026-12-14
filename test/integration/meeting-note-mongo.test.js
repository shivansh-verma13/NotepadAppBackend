import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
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
  async function serve(connection){
    const createOnce=createMongoMeetingNoteWriter({users:connection.db.collection('users'),ownerObjectId:id=>new mongoose.Types.ObjectId(id),newNoteObjectId:()=>new mongoose.Types.ObjectId()});
    const receive=createMeetingNoteReceiver({createOnce,notesOrigin:'https://notes.example.test',authorize:async ({delegation})=>{
      const idx=['fixture-a','fixture-b'].indexOf(delegation);
      return idx===-1?null:{ownerId:String(ids[idx]),scope:'notes:meeting:create'};
    }});
    const server=createServer(notesMeetingHttpHandler({receive})).listen(0,'127.0.0.1');
    await once(server,'listening');
    return server;
  }
  const servers=await Promise.all([serve(left),serve(right)]);
  t.after(async()=>{await Promise.all(servers.map(s=>new Promise(resolve=>s.close(resolve))));await Promise.all([left.close(),right.close()]);await mongod.stop()});
  const draft={proposalId:'fiction-mongo',title:'Moon lab',body:'Find synthetic telescope',sources:[{meetingId:'fiction',segmentId:'seg1'}]};
  function send(i, body=draft, token='fixture-a'){
    return fetch('http://127.0.0.1:'+servers[i].address().port+'/mcp/create_meeting_note',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','idempotency-key':'meeting-note:v1:'+draft.proposalId},body:JSON.stringify(body)});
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
});
