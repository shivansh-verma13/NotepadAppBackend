import test from 'node:test';
import assert from 'node:assert/strict';
import { createNoteControllers } from '../controllers/notes-service.js';
import { verifyToken, createToken } from '../utils/token-manager.js';
import { COOKIE_NAME } from '../utils/constants.js';
import { createHash, randomBytes } from 'node:crypto';

const owner = '111111111111111111111111';
const noteID = '222222222222222222222222';
function response(id = owner) {
  return { locals: { jwtData: { id } }, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
}
test('invalid and oversized drafts never reach the database', async () => {
  const controller = createNoteControllers({ findOneAndUpdate() { throw new Error('must not run'); } });
  for (const body of [{ title:' ',content:'hello' },{ title:'title',content:'x'.repeat(20001) },{ title:{ $ne:null },content:'hello' }]) {
    const res = response(); await controller.createUserNote({body},res); assert.equal(res.code,400);
  }
});
test('create uses atomic push with an owner and database-enforced note cap', async () => {
  const controller = createNoteControllers({ async findById() { return {}; }, async findOneAndUpdate(filter,update,options) {
    assert.equal(filter._id,owner); assert.equal(filter.$expr.$lt[1],200);
    assert.deepEqual(filter.notesStore,{$ne:2}); assert.ok(filter.$and[0].$expr.$lte);
    assert.deepEqual(update,{$push:{notes:{title:'title',content:'content'}}});
    assert.equal(options.runValidators,true); assert.deepEqual(options.projection,{notes:1});
    return {notes:[{title:'title',content:'content'}]};
  } });
  const res = response(); await controller.createUserNote({body:{title:' title ',content:'content'}},res); assert.equal(res.code,201);
});
test('edit and delete cannot target a note without its authenticated owner', async () => {
  const seen=[];
  const controller=createNoteControllers({async findById() { return {}; }, async findOne() { return {}; }, async findOneAndUpdate(filter,update) { seen.push({filter,update}); return null; }});
  const edit=response(); await controller.updateUserNote({body:{noteID,content:'updated'}},edit);
  const remove=response(); await controller.deleteNote({params:{noteID}},remove);
  assert.equal(edit.code,404); assert.equal(remove.code,404);
  for(const {filter} of seen) assert.deepEqual([filter._id,filter['notes._id'],filter.notesStore],[owner,noteID,{$ne:2}]);
  const conditions = seen[0].update[0].$set.notes.$map.in.$cond;
  assert.equal(conditions[0].$eq[1].toString(),noteID);
  assert.deepEqual(conditions[1].$mergeObjects[1].content,{$literal:'updated'});
  assert.deepEqual(seen[1].update,{$pull:{notes:{_id:noteID}}});
});
test('unauthenticated and malformed IDs fail before database access', async () => {
  const controller=createNoteControllers({findOneAndUpdate(){throw Error('must not run');}});
  const unauth=response('invalid'); await controller.createUserNote({body:{}},unauth); assert.equal(unauth.code,401);
  const invalid=response(); await controller.deleteNote({params:{noteID:'invalid'}},invalid); assert.equal(invalid.code,400);
});
test('database errors do not expose internal messages', async () => {
  const controller=createNoteControllers({async findById(){throw Error('private connection details');}});
  const res=response(); await controller.getUserNotes({},res); assert.equal(res.code,500); assert.equal(JSON.stringify(res.data).includes('private'),false);
});
test('expired, tampered and invalid signed-cookie tokens return 401 without a rejected promise', () => {
  process.env.JWT_SECRET=randomBytes(32).toString('hex');
  for(const token of [false,'tampered',createToken('demo',owner,'-1s'),createToken('demo','invalid','1m')]) {
    const res=response(); let called=false;
    verifyToken({signedCookies:{[COOKIE_NAME]:token}},res,()=>{called=true;});
    assert.equal(res.code,401); assert.equal(called,false);
  }
  const res=response(); let called=false;
  verifyToken({signedCookies:{[COOKIE_NAME]:createToken('demo',owner,'1m')}},res,()=>{called=true;});
  assert.equal(called,true); assert.equal(res.locals.jwtData.id,owner);
});

test('invalid, expired and future create keys fail before database access', async () => {
  const time=1800000000000;
  const uuid='11111111-1111-4111-8111-111111111111';
  const controller=createNoteControllers({updateOne(){throw Error('must not run');},findOneAndUpdate(){throw Error('must not run');}},()=>time);
  for(const createKey of [null,{},'bad',`${time-86400000}.${uuid}`,`${time+60001}.${uuid}`,'x'.repeat(500)]) {
    const res=response();
    await controller.createUserNote({body:{title:'Title',content:'Content',createKey}},res);
    assert.equal(res.code,400);
  }
});


test('invalid conditional revisions never reach persistence', async () => {
  const controller=createNoteControllers({findOneAndUpdate(){throw Error('must not run');}});
  for (const expectedRevision of [null,-1,1.5,'0',{},Number.MAX_SAFE_INTEGER,Infinity]) {
    const edit=response(); await controller.updateUserNote({body:{noteID,content:'Draft',expectedRevision}},edit);
    const remove=response(); await controller.deleteNote({params:{noteID},body:{expectedRevision}},remove);
    assert.equal(edit.code,400); assert.equal(remove.code,400);
  }
});

test('conditional failures distinguish owner-scoped conflict from missing without leaking notes', async () => {
  let exists=true;
  const controller=createNoteControllers({
    async findById() { return {}; },
    async findOne(filter) {assert.deepEqual(filter,{_id:owner});return {notes:exists?[{_id:noteID,revision:4}]:[]};},
    async findOneAndUpdate(filter) {
      assert.equal(filter._id,owner);
      assert.deepEqual(filter.notes,{$elemMatch:{_id:noteID,revision:3}});
      return null;
    },
    async exists(filter) {assert.deepEqual(filter,{_id:owner,notesStore:{$ne:2},'notes._id':noteID});return exists;}
  });
  const edit=response(); await controller.updateUserNote({body:{noteID,content:'Draft',expectedRevision:3}},edit);
  assert.equal(edit.code,409);assert.equal(edit.data.code,'NOTE_CONFLICT');assert.equal('notes' in edit.data,false);
  exists=false;
  const remove=response();await controller.deleteNote({params:{noteID},body:{expectedRevision:3}},remove);
  assert.equal(remove.code,404);assert.deepEqual(remove.data,{message:'Note not found'});
});

test('conflict lookup errors use the redacted failure boundary',async()=>{
  const controller=createNoteControllers({async findById(){return {};},async findOneAndUpdate(){return null;},async findOne(){throw Error('private');}});
  const edit=response();await controller.updateUserNote({body:{noteID,content:'Draft',expectedRevision:1}},edit);
  assert.equal(edit.code,500);assert.equal(JSON.stringify(edit.data).includes('private'),false);
});

test('malformed formatting on create or edit never reaches persistence', async () => {
  const controller = createNoteControllers({findOneAndUpdate(){assert.fail('must not run');}});
  const content = 'a😀bc';
  for (const formatting of [
    null, {}, [{start:0,end:1}], [{start:0,end:1,bold:false}], [{start:0,end:1,color:'#214F91'}],
    [{start:0,end:1,color:'red'}], [{start:0,end:1,extra:true,bold:true}],
    [{start:-1,end:1,bold:true}], [{start:0,end:0,bold:true}], [{start:0,end:6,bold:true}],
    [{start:0,end:2,bold:true}], [{start:2,end:3,bold:true}],
    [{start:3,end:5,bold:true},{start:0,end:1,italic:true}],
    [{start:0,end:3,bold:true},{start:1,end:5,italic:true}],
    Array(1001).fill({start:0,end:1,bold:true}),
  ]) {
    const create = response();
    await controller.createUserNote({body:{title:'Title',content,formatting}},create);
    assert.equal(create.code,400);
    const edit = response();
    await controller.updateUserNote({body:{noteID,content,formatting}},edit);
    assert.equal(edit.code,400);
  }
});

test('formatted create hashes distinguish styles and preserve unformatted retry compatibility', async () => {
  const time = 1800000000000;
  const createKey = `${time}.11111111-1111-4111-8111-111111111111`;
  const hashes = [];
  const controller = createNoteControllers({
    async updateOne(){},
    async findById(){return {};},
    async findOneAndUpdate(_filter,{$push}) {
      hashes.push($push.noteCreates.hash);
      return {notes:[$push.notes]};
    },
  }, () => time);
  for (const formatting of [
    undefined, [], [{start:0,end:2,bold:true}], [{start:0,end:1,bold:true},{start:1,end:2,bold:true}],
    [{start:0,end:2,italic:true}],
  ]) {
    const res = response();
    await controller.createUserNote({body:{title:' Title ', content:'abc',createKey,formatting}},res);
    assert.equal(res.code,201);
  }
  const legacyHash = createHash('sha256').update(JSON.stringify(['Title','abc'])).digest('hex');
  assert.deepEqual(hashes.slice(0,2),[legacyHash,legacyHash]);
  assert.notEqual(hashes[2],legacyHash);
  assert.equal(hashes[2],hashes[3]);
  assert.notEqual(hashes[2],hashes[4]);
});
