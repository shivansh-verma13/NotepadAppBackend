import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { hash, getRounds } from "bcrypt";
import { UserModel } from "../../models/user.js";
import { LooseEndMarkModel } from "../../models/loose-end-mark.js";
import { PLACES, notesOf, startWorld } from "./helpers.js";

for (const [where, place] of PLACES) test(`real local MongoDB: one-note replies, finished marks, two accounts and account changes (${where})`, { timeout: 180000 }, async t => {
  const { start } = await startWorld(t, place);
  const server = await start();
  const { call, register } = server;
  const a = await register("replies-a");
  const b = await register("replies-b");
  const owner = await UserModel.findOne({ username: "replies-a" });
  const send = (who, method, path, body) => call(path, { method, body, cookie: who.cookie });

  const createKey = `${Date.now()}.${randomUUID()}`;
  const draft = { title: "Jobs", content: "- [ ] post the form", createKey, reply: "note" };
  const created = await send(a, "POST", "/notes/newNote", draft);
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.body), ["note"]);
  const noteId = created.body.note._id;
  const retried = await send(a, "POST", "/notes/newNote", draft);
  assert.equal(retried.status, 201);
  assert.equal(retried.body.note._id, noteId);
  assert.equal((await notesOf(owner._id)).length, 1);

  // Old clients keep the full list, including when retrying.
  const legacy = { title: "Other", content: "text", createKey: `${Date.now()}.${randomUUID()}` };
  assert.equal((await send(a, "POST", "/notes/newNote", legacy)).body.notes.length, 2);
  assert.equal((await send(a, "POST", "/notes/newNote", legacy)).body.notes.length, 2);
  assert.equal((await send(a, "POST", "/notes/newNote", { ...draft, reply: "all" })).status, 400);

  const updated = await send(a, "PATCH", "/notes/updateNote", { noteID: noteId, content: "- [ ] post the form today", expectedRevision: 0, reply: "note" });
  assert.deepEqual([updated.status, updated.body.note._id, updated.body.note.revision], [200, noteId, 1]);
  assert.equal((await send(a, "PATCH", "/notes/updateNote", { noteID: noteId, content: "stale", expectedRevision: 0, reply: "note" })).status, 409);
  const one = await send(a, "GET", `/notes/${noteId}`);
  assert.deepEqual([one.status, one.body.note.content], [200, "- [ ] post the form today"]);

  // Account B uses account A's IDs everywhere.
  const key = createHash("sha256").update("line").digest("hex");
  const tick = (who, body) => send(who, "PATCH", "/loose-ends/done", body);
  assert.equal((await tick(a, { noteId, key, done: true })).status, 200);
  assert.equal((await tick(a, { noteId, key, done: true })).status, 200);
  assert.equal((await send(b, "GET", `/notes/${noteId}`)).status, 404);
  assert.equal((await send(b, "GET", "/notes/not-an-id")).status, 404);
  assert.equal((await send(b, "PATCH", "/notes/updateNote", { noteID: noteId, content: "taken", reply: "note" })).status, 404);
  assert.equal((await send(b, "DELETE", `/notes/deleteNote/${noteId}`, { reply: "note" })).status, 404);
  assert.equal((await tick(b, { noteId, key, done: false })).status, 404);
  assert.equal((await tick(b, { noteId, key, done: true })).status, 404);
  assert.deepEqual((await send(b, "GET", "/loose-ends/done")).body, { done: [] });
  assert.deepEqual((await send(a, "GET", "/loose-ends/done")).body, { done: [{ noteId, key }] });
  assert.equal((await send(a, "GET", `/notes/${noteId}`)).body.note.content, "- [ ] post the form today");
  for (const body of [{ noteId, key, done: true, ownerId: "x" }, { noteId, key: "short", done: true }, { noteId, key, done: "yes" }]) {
    assert.equal((await tick(a, body)).status, 400);
  }
  assert.equal((await tick(a, { noteId, key, done: false })).body.done, false);
  assert.deepEqual((await send(a, "GET", "/loose-ends/done")).body, { done: [] });

  await tick(a, { noteId, key, done: true });
  const removed = await send(a, "DELETE", `/notes/deleteNote/${noteId}`, { reply: "note" });
  assert.deepEqual(removed.body, { deleted: noteId });
  assert.equal(await LooseEndMarkModel.countDocuments(), 0);
  // The retry key of a deleted note does not create it again.
  const gone = await send(a, "POST", "/notes/newNote", draft);
  assert.deepEqual([gone.status, gone.body.code], [409, "NOTE_ALREADY_CREATED"]);

  // Account deletion removes every record kept outside the user document.
  const other = (await send(b, "POST", "/notes/newNote", { title: "Kept", content: "text", reply: "note" })).body.note._id;
  await tick(b, { noteId: other, key, done: true });
  const second = (await send(a, "POST", "/notes/newNote", { title: "Mine", content: "text", reply: "note" })).body.note._id;
  await tick(a, { noteId: second, key, done: true });
  const usage = UserModel.db.db.collection("ai_usage");
  const otherId = String((await UserModel.findOne({ username: "replies-b" }))._id);
  await usage.insertMany([{ _id: `u:${owner.id}:2026-01-01`, ask: 1 }, { _id: `u:${otherId}:2026-01-01`, ask: 1 }, { _id: "g:2026-01-01", ask: 1 }]);
  // If the marks cannot be removed, the account stays so that deleting can be retried.
  const failing = t.mock.method(LooseEndMarkModel, "deleteMany", async () => { throw new Error("database unavailable"); });
  const remove = () => send(a, "POST", "/user/delete-account", { password: "a made-up password", confirmDelete: true });
  assert.equal((await remove()).status, 500);
  assert.ok(await UserModel.exists({ _id: owner._id }));
  failing.mock.restore();
  assert.equal((await remove()).status, 204);
  assert.deepEqual((await LooseEndMarkModel.find().lean()).map(mark => String(mark.noteId)), [other]);
  assert.deepEqual((await usage.find().toArray()).map(row => row._id).sort(), ["g:2026-01-01", `u:${otherId}:2026-01-01`]);
});

for (const [where, place] of PLACES) test(`real local MongoDB: password change clears the recovery code, account actions share a limit, weak hashes upgrade (${where})`, { timeout: 180000 }, async t => {
  const { start } = await startWorld(t, place);
  const { call, register } = await start();
  const a = await register("secure-a");
  const b = await register("secure-b");
  const post = (who, path, body) => call(path, { method: "POST", body, cookie: who.cookie });

  assert.equal((await post(a, "/user/recovery-code", { password: "a made-up password" })).status, 200);
  await UserModel.collection.updateOne({ username: "secure-a" }, { $set: { verifiedRecoveryEmail: "made-up@example.test" } });
  const changed = await post(a, "/user/change-password", { password: "a made-up password", newPassword: "another made-up password" });
  assert.deepEqual(changed.body, { message: "Password changed", recoveryCodeCleared: true });
  const raw = await UserModel.collection.findOne({ username: "secure-a" });
  assert.equal(raw.recoveryDigest, undefined);
  assert.equal(raw.verifiedRecoveryEmail, "made-up@example.test");
  assert.equal(getRounds(raw.password), 10);

  // Ten a quarter hour per account, whichever of the actions is used.
  a.cookie = changed.headers.get("set-cookie").split(";")[0];
  for (let i = 0; i < 8; i++) {
    const path = ["/user/recovery-code", "/user/delete-account"][i % 2];
    assert.notEqual((await post(a, path, {})).status, 429);
  }
  for (const path of ["/user/change-password", "/user/delete-account", "/user/recovery-code", "/user/email-recovery/enroll"]) {
    const blocked = await post(a, path, {});
    assert.equal(blocked.status, 429, path);
    assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  }
  assert.notEqual((await post(b, "/user/recovery-code", { password: "a made-up password" })).status, 429);
  // Signing in is never blocked by the account allowance.
  assert.equal((await call("/user/login", { method: "POST", body: { username: "secure-a", password: "another made-up password" } })).status, 200);

  for (const [username, cost, after] of [["low-cost", 4, 10], ["high-cost", 11, 11]]) {
    await UserModel.create({ name: "Old", username, password: await hash("an older password", cost) });
    const signIn = password => call("/user/login", { method: "POST", body: { username, password } });
    assert.equal((await signIn("a wrong password")).status, 401);
    assert.equal(getRounds((await UserModel.findOne({ username })).password), cost);
    assert.equal((await signIn("an older password")).status, 200);
    assert.equal(getRounds((await UserModel.findOne({ username })).password), after);
    assert.equal((await signIn("an older password")).status, 200);
  }
});
