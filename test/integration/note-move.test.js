import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import mongoose, { Types } from "mongoose";
import { UserModel } from "../../models/user.js";
import { NoteModel } from "../../models/note.js";
import { createMongoMeetingNoteWriter } from "../../meeting-note/mongo-writer.js";
import { runMove, fingerprint } from "../../scripts/note-move.mjs";
import { startWorld } from "./helpers.js";

const run = promisify(execFile);
const script = name => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
const exact = { promoteValues: false };
const DAY = 24 * 60 * 60 * 1000;

// One made-up account per call, with notes the schemas do not fully describe.
async function legacyAccount(username, count = 3) {
  const _id = new Types.ObjectId();
  const notes = Array.from({ length: count }, (_, index) => ({ _id: new Types.ObjectId(), title: `Note ${index}`, content: `Body ${index} 😀` }));
  if (count) {
    Object.assign(notes[0], { revision: new mongoose.mongo.Double(2), meetingSources: [{ room: "made-up", at: new Date(0), nested: { n: 1 } }], formattingData: "x" });
    if (count > 1) Object.assign(notes[1], { revision: 4, unknownField: null });
  }
  await UserModel.collection.insertOne({ _id, name: "Made up", username, password: "not used", notes, meetingNoteReceipts: [{ key: "k", digest: "d", noteId: notes[0]?._id }] });
  return _id;
}
const userDoc = id => UserModel.collection.findOne({ _id: id }, exact);
const rows = id => NoteModel.collection.find({ ownerId: id }, exact).sort({ _id: 1 }).toArray();
const stripped = list => list.map(({ ownerId, createdAt, updatedAt, ...note }) => note);
const quiet = () => {};

test("move and move back: dry run, exact copy, mismatch, interruption and repeat", { timeout: 180000 }, async t => {
  await startWorld(t);
  const { connection } = mongoose;
  const move = options => runMove({ connection, log: quiet, ...options });
  const first = await legacyAccount("move-a");
  const second = await legacyAccount("move-b");
  const empty = await legacyAccount("move-empty", 0);
  const original = new Map();
  for (const id of [first, second, empty]) original.set(String(id), fingerprint((await userDoc(id)).notes));
  const untouched = async id => {
    const user = await userDoc(id);
    assert.equal(user.notesStore, undefined);
    assert.equal(user.noteCount, undefined);
    assert.equal(fingerprint(user.notes), original.get(String(id)));
  };

  // A dry run does the whole copy and saves nothing.
  const lines = [];
  const dry = await runMove({ connection, log: line => lines.push(line) });
  assert.deepEqual([dry.ok, dry.accounts, dry.notes], [true, 3, 6]);
  assert.equal(await NoteModel.collection.countDocuments(), 0);
  for (const id of [first, second, empty]) await untouched(id);
  assert.ok(!lines.join("\n").includes("Body"));

  // A copy that differs stops the run and leaves that account and all later ones alone.
  const stopped = await move({ apply: true, onCopied: ({ session, ownerId, notes }) =>
    ownerId.equals(first) ? notes.updateOne({ ownerId }, { $set: { title: "changed" } }, { session }) : null });
  assert.deepEqual([stopped.ok, stopped.accounts], [false, 0]);
  for (const id of [first, second, empty]) await untouched(id);
  assert.equal(await NoteModel.collection.countDocuments(), 0);

  // A field that would be overwritten also stops it.
  await UserModel.collection.updateOne({ _id: first }, { $set: { "notes.0.ownerId": "someone" } });
  assert.equal((await move({ apply: true, ownerId: first })).ok, false);
  await UserModel.collection.updateOne({ _id: first }, { $unset: { "notes.0.ownerId": 1 } });
  await untouched(first);

  // One account first, and a failure halfway through the next changes nothing there.
  assert.equal((await move({ apply: true, ownerId: first })).accounts, 1);
  const broken = await move({ apply: true, onCopied: () => { throw new Error("made-up failure"); } });
  assert.equal(broken.ok, false);
  await untouched(second);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: second }), 0);

  const moved = await userDoc(first);
  assert.equal(Number(moved.notesStore), 2);
  assert.equal(Number(moved.noteCount), 3);
  assert.equal(Number(moved.noteChars), 3 * [..."Body 0 😀"].length);
  assert.equal(fingerprint(moved.notes), original.get(String(first)));
  assert.equal(moved.meetingNoteReceipts.length, 1);
  assert.equal(fingerprint(stripped(await rows(first))), original.get(String(first)));
  assert.equal((await rows(first))[0].revision._bsontype, "Double");

  // Running again only picks up what is left.
  assert.deepEqual([(await move({ apply: true })).accounts, (await move({ apply: true })).found], [2, 0]);
  assert.equal(await NoteModel.collection.countDocuments(), 6);

  // Back again: new notes, edits and deletions come with it.
  const rowsNow = await rows(first);
  const added = { _id: new Types.ObjectId(), ownerId: first, title: "Later", content: "added after the move", revision: 0, createdAt: new Date(), updatedAt: new Date() };
  // Deleting in the collection removes the old copy too, as the app does.
  await NoteModel.collection.deleteOne({ _id: rowsNow[2]._id });
  await UserModel.collection.updateOne({ _id: first }, { $pull: { notes: { _id: rowsNow[2]._id } } });
  await NoteModel.collection.updateOne({ _id: rowsNow[1]._id }, { $set: { content: "edited after the move" } });
  await NoteModel.collection.insertOne(added);
  const expected = fingerprint(stripped(await rows(first)));
  const oldArray = fingerprint((await userDoc(first)).notes);

  assert.equal((await move({ back: true })).accounts, 3);
  assert.equal(Number((await userDoc(first)).notesStore), 2, "a dry run back changes nothing");

  // A missing row means the count is wrong, so the array is not replaced.
  await NoteModel.collection.deleteOne({ _id: added._id });
  assert.equal((await move({ back: true, apply: true, ownerId: first })).ok, false);
  assert.equal(fingerprint((await userDoc(first)).notes), oldArray);
  await NoteModel.collection.insertOne(added);

  assert.equal((await move({ back: true, apply: true })).accounts, 3);
  const restored = await userDoc(first);
  assert.deepEqual([restored.notesStore, restored.movedAt, restored.noteCount, restored.noteChars], [undefined, undefined, undefined, undefined]);
  // Nothing is left behind in the collection.
  assert.equal(await NoteModel.collection.countDocuments(), 0);
  assert.equal(fingerprint(restored.notes), expected);
  assert.equal(fingerprint((await userDoc(second)).notes), original.get(String(second)));

  // Moving forward again replaces the out-of-date rows.
  assert.equal((await move({ apply: true, ownerId: first })).ok, true);
  assert.equal(fingerprint(stripped(await rows(first))), expected);
});

test("saves made while a move is running are kept, and moved accounts keep their recap retries", { timeout: 180000 }, async t => {
  const { start } = await startWorld(t, 1);
  const { call, register } = await start();
  const a = await register("saver");
  const owner = (await UserModel.findOne({ username: "saver" }))._id;
  const send = (method, path, body) => call(path, { method, body, cookie: a.cookie });
  const create = title => send("POST", "/notes/newNote", { title, content: "text", reply: "note" });
  const one = (await create("one")).body.note;
  const writer = createMongoMeetingNoteWriter({ users: UserModel.collection, notes: NoteModel.collection,
    ownerObjectId: id => new Types.ObjectId(id), newNoteObjectId: () => new Types.ObjectId() });
  const recap = key => ({ ownerId: String(owner), key, digest: key, draft: { title: key, body: "recap", sources: [{ made: "up" }] } });
  const saved = await writer(recap("before"));

  // These start while the account is half moved, so they must land in the new place.
  let during;
  const result = await runMove({ connection: mongoose.connection, apply: true, log: quiet, onCopied: async () => {
    during ??= Promise.all([
      create("during"),
      send("PATCH", "/notes/updateNote", { noteID: one._id, content: "edited during the move", expectedRevision: 0, reply: "note" }),
      writer(recap("during-recap")),
    ]);
    await new Promise(resolve => setTimeout(resolve, 500));
  } });
  assert.equal(result.ok, true);
  const [created, edited] = await during;
  assert.deepEqual([created.status, edited.status], [201, 200]);
  const titles = (await send("GET", "/notes/all-notes")).body.userNotes.map(note => note.title).sort();
  assert.deepEqual(titles, ["before", "during", "during-recap", "one"]);
  assert.equal((await send("GET", `/notes/${one._id}`)).body.note.content, "edited during the move");
  assert.equal((await NoteModel.collection.findOne({ title: "during-recap" })).meetingSources[0].made, "up");

  // Retrying a recap saved before the move finds the same note, and only once.
  assert.deepEqual(await writer(recap("before")), saved);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: owner }), 4);
  await assert.rejects(writer({ ...recap("before"), digest: "other" }), /IDEMPOTENCY_CONFLICT/);
  await send("DELETE", `/notes/deleteNote/${saved.id}`);
  await assert.rejects(writer(recap("before")), /NOTE_NO_LONGER_AVAILABLE/);
  const user = await userDoc(owner);
  assert.deepEqual([Number(user.noteCount), Number(user.noteChars)], [3, "edited during the move".length + "text".length + "recap".length]);
  // Deleting a moved note also removes the copy the move left in the old array.
  assert.equal((await send("DELETE", `/notes/deleteNote/${one._id}`)).status, 200);
  assert.ok(!(await userDoc(owner)).notes.some(note => String(note._id) === one._id));
});

test("the commands default to a dry run, refuse to guess, and a killed run leaves whole accounts", { timeout: 180000 }, async t => {
  const { settings } = await startWorld(t);
  const env = { ...process.env, MONGODB_URL: settings.mongoUrl };
  const command = (name, args = [], extra = {}) => run(process.execPath, [script(name), ...args], { cwd: tmpdir(), env: { ...env, ...extra } });
  const first = await legacyAccount("cli-a");
  const second = await legacyAccount("cli-b");

  const dry = await command("move-notes.mjs");
  assert.match(dry.stdout, /DRY RUN[\s\S]*Checked: 2 account\(s\), 6 note/);
  assert.equal((await userDoc(first)).notesStore, undefined);
  await assert.rejects(command("move-notes.mjs", ["--apply"]), /Options/);
  await assert.rejects(command("move-notes.mjs", ["--apply", "--all", "--username", "cli-a"]), /Options/);
  await assert.rejects(command("move-notes.mjs", ["--aply"]), /Options/);
  await assert.rejects(command("move-notes.mjs", ["--apply", "--username", "nobody"]), /exactly one/);
  await assert.rejects(command("move-notes.mjs", [], { MONGODB_URL: "" }), /MONGODB_URL/);
  assert.match((await command("move-notes.mjs", ["--apply", "--username", "cli-a"])).stdout, /Moved: 1 account/);
  assert.match((await command("move-notes-back.mjs", ["--apply", "--username", "cli-a"])).stdout, /Moved: 1 account/);
  assert.equal((await userDoc(first)).notesStore, undefined);

  // Kill a real process in the middle of the second account's transaction.
  await UserModel.db.db.admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: 5 });
  const child = `import mongoose from "mongoose";
    import { runMove } from ${JSON.stringify(pathToFileURL(script("note-move.mjs")).href)};
    await mongoose.connect(process.env.MONGODB_URL, { autoIndex: false, autoCreate: false });
    await runMove({ connection: mongoose.connection, apply: true, onCopied: ({ ownerId }) => {
      if (String(ownerId) === ${JSON.stringify(String(second))}) process.kill(process.pid, "SIGKILL");
    } });`;
  await assert.rejects(run(process.execPath, ["--input-type=module", "-e", child], { cwd: fileURLToPath(new URL("../..", import.meta.url)), env }));
  assert.equal(Number((await userDoc(first)).notesStore), 2);
  assert.equal((await userDoc(second)).notesStore, undefined);
  assert.equal((await userDoc(second)).notes.length, 3);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: second }), 0);
  assert.match((await command("move-notes.mjs", ["--apply", "--all"])).stdout, /Moved: 1 account\(s\), 3 note/);
  assert.equal(await NoteModel.collection.countDocuments(), 6);
});

test("a note saved by an older server stops the move back, and old arrays clear only after 14 days", { timeout: 180000 }, async t => {
  const { settings } = await startWorld(t);
  const { connection } = mongoose;
  const task = options => runMove({ connection, log: quiet, ...options });
  const clean = await legacyAccount("old-a");
  const stale = await legacyAccount("old-b");
  assert.equal((await task({ apply: true })).accounts, 2);
  assert.ok(Math.abs((await userDoc(clean)).movedAt - Date.now()) < 60000);
  const age = (id, days) => UserModel.collection.updateOne({ _id: id }, { $set: { movedAt: new Date(Date.now() - days * DAY) } });

  // What an older server does: it writes to the array and never sees the collection.
  const late = { _id: new Types.ObjectId(), title: "late", content: "saved by an older server" };
  await UserModel.collection.updateOne({ _id: stale }, { $push: { notes: late } });
  const lines = [];
  const back = await runMove({ connection, back: true, apply: true, ownerId: stale, log: line => lines.push(line) });
  assert.equal(back.ok, false);
  assert.match(lines.join("\n"), /newer note that is not in the collection/);
  assert.equal((await userDoc(stale)).notes.length, 4);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: stale }), 3);

  // Too recent to clear.
  await age(clean, 13);
  assert.equal((await task({ clear: true, apply: true })).found, 0);
  await age(clean, 15);
  assert.deepEqual([(await task({ clear: true })).accounts, (await userDoc(clean)).notes.length], [1, 3]);

  // The stranded note is kept: it is newer than the move.
  await UserModel.collection.updateOne({ _id: stale }, { $pull: { notes: { _id: late._id } } });
  await UserModel.collection.updateOne({ _id: stale }, { $push: { notes: { ...late, _id: new Types.ObjectId() } } });
  await age(stale, 15);
  await UserModel.collection.updateOne({ _id: clean }, { $set: { noteCount: 4 } });
  assert.equal((await task({ clear: true, apply: true, ownerId: clean })).ok, false, "an incomplete collection keeps the copy");
  await UserModel.collection.updateOne({ _id: clean }, { $set: { noteCount: 3 } });
  assert.equal((await task({ clear: true, apply: true, ownerId: stale })).ok, false);
  assert.equal((await userDoc(stale)).notes.length, 4);

  const env = { ...process.env, MONGODB_URL: settings.mongoUrl };
  const command = args => run(process.execPath, [script("clear-old-notes.mjs"), ...args], { cwd: tmpdir(), env });
  assert.match((await command(["--username", "old-a"])).stdout, /DRY RUN[\s\S]*Checked: 1 account\(s\), 3 note/);
  assert.equal((await userDoc(clean)).notes.length, 3);
  await assert.rejects(command(["--apply"]), /Options/);
  assert.match((await command(["--apply", "--username", "old-a"])).stdout, /Cleared: 1 account\(s\), 3 note/);
  assert.deepEqual((await userDoc(clean)).notes, []);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: clean }), 3);

  // A cleared account still moves back whole.
  assert.equal((await task({ back: true, apply: true, ownerId: clean })).notes, 3);
  assert.equal((await userDoc(clean)).notes.length, 3);
  assert.equal(await NoteModel.collection.countDocuments({ ownerId: clean }), 0);
});
