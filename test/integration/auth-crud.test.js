import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";
import { UserModel } from "../../models/user.js";
import { PLACES, notesOf, seedNotes, startDatabase } from "./helpers.js";

for (const [where, place] of PLACES) test(`real local MongoDB: register, cookie auth, owner-scoped CRUD, reconnect, logout and login (${where})`, { timeout: 180000 }, async t => {
  const mongoUri = await startDatabase(t, "notes_synthetic_integration");
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  const settings = readConfig({ ...process.env, NODE_ENV: "test", MONGODB_URL: mongoUri, COOKIE_SECRET: randomBytes(32).toString("hex"), FRONTEND_ORIGINS: "http://localhost:3000", COOKIE_SAME_SITE: "lax" });
  await connectToDatabase(settings.mongoUrl);
  t.after(() => disconnectFromDatabase());
  await UserModel.init();
  assert.equal(UserModel.db.config.autoIndex, false);
  assert.equal((await UserModel.collection.indexes()).some(index => index.name === "username_unique"), false);
  // A failed rehearsal must leave both legacy accounts and their notes intact.
  const legacy = UserModel.db.collection("synthetic_legacy_duplicates");
  const legacyRecords = ["A", "B"].map(name => ({ name, username: "synthetic-duplicate", notes: [{ title: name, content: "Preserve me" }] }));
  await legacy.insertMany(legacyRecords);
  await assert.rejects(legacy.createIndex({ username: 1 }, { unique: true, name: "username_unique" }), error => error.code === 11000);
  assert.deepEqual(await legacy.find({}).toArray(), legacyRecords);
  await UserModel.collection.createIndex({ username: 1 }, { unique: true, name: "username_unique" });
  const usernameIndex = (await UserModel.collection.indexes()).find(index => index.name === "username_unique");
  assert.equal(usernameIndex.unique, true);
  assert.deepEqual(usernameIndex.key, { username: 1 });
  const server = createApp(settings, { newAccountStore: place }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const request = (path, method = "GET", body, cookie) => fetch(`${base}/notepad${path}`, {
    method, headers: { Origin: "http://localhost:3000", "X-Notes-Request": "1", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const password = "synthetic test password";
  // Generated locally with the upstream bcrypt 5.1.1 Windows N-API binary.
  // Synthetic fixture only: upgrading bcrypt must not require account rehashing.
  const legacyHash = "$2b$10$8i0K96tO3FfZJx2BsPUR8uTL/G0Vw1ArhpX33EXKmK8iftMQ0VJGK";
  await UserModel.create({ name: "Synthetic Legacy", username: "synthetic-legacy", password: legacyHash });
  const legacyWrong = await request("/user/login", "POST", { username: "synthetic-legacy", password: "incorrect" });
  assert.equal(legacyWrong.status, 401);
  assert.equal(legacyWrong.headers.get("set-cookie"), null);
  const legacyLogin = await request("/user/login", "POST", { username: "synthetic-legacy", password: "synthetic legacy password" });
  assert.equal(legacyLogin.status, 200);
  const legacyCookie = legacyLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await request("/user/auth", "GET", undefined, legacyCookie)).status, 200);
  assert.equal((await UserModel.findOne({ username: "synthetic-legacy" })).password, legacyHash);
  // Hold both preflight lookups until they complete, forcing the check-before-save race.
  const originalFindOne = UserModel.findOne;
  let release;
  const bothChecked = new Promise(resolve => { release = resolve; });
  let checked = 0;
  const restoreFindOne = () => { UserModel.findOne = originalFindOne; };
  t.after(restoreFindOne);
  UserModel.findOne = function (filter, ...args) {
    const query = originalFindOne.call(this, filter, ...args);
    if (filter.username !== "synthetic-race") return query;
    return { select: async fields => {
      const result = await query.select(fields);
      assert.equal(result, null);
      if (++checked === 2) release();
      await bothChecked;
      return result;
    } };
  };
  const raced = await Promise.all(["A", "B"].map(name => request("/user/register", "POST", { name, username: "synthetic-race", password })));
  restoreFindOne();
  assert.deepEqual(raced.map(response => response.status).sort(), [201, 409]);
  assert.equal(await UserModel.countDocuments({ username: "synthetic-race" }), 1);
  const loser = raced.find(response => response.status === 409);
  assert.equal(loser.headers.get("set-cookie"), null);
  assert.deepEqual(await loser.json(), { message: "Username is unavailable" });
  const raceLogin = await request("/user/login", "POST", { username: "synthetic-race", password });
  assert.equal(raceLogin.status, 200);
  assert.equal((await request("/user/auth", "GET", undefined, raceLogin.headers.get("set-cookie").split(";")[0])).status, 200);
  const register = await request("/user/register", "POST", { name: "Synthetic Owner", username: "synthetic-owner", password });
  assert.equal(register.status, 201);
  const rawCookie = register.headers.get("set-cookie");
  assert.match(rawCookie, /HttpOnly/); assert.match(rawCookie, /SameSite=Lax/); assert.doesNotMatch(rawCookie, /Domain=/);
  const cookie = rawCookie.split(";")[0];
  assert.equal((await request("/user/auth", "GET", undefined, cookie)).status, 200);
  assert.equal((await request("/user/register", "POST", { name: "Duplicate", username: "synthetic-owner", password })).status, 409);
  const user = await UserModel.findOne({ username: "synthetic-owner" });
  assert.notEqual(user.password, password);
  const created = await request("/notes/newNote", "POST", { title: "Synthetic note", content: "Persisted locally" }, cookie);
  assert.equal(created.status, 201);
  const noteID = (await created.json()).notes[0]._id;
  const second = await request("/user/register", "POST", { name: "Synthetic Other", username: "synthetic-other", password });
  assert.equal(second.status, 201);
  const otherCookie = second.headers.get("set-cookie").split(";")[0];
  assert.deepEqual((await (await request("/notes/all-notes", "GET", undefined, otherCookie)).json()).userNotes, []);
  assert.equal((await request(`/notes/deleteNote/${noteID}`, "DELETE", undefined, otherCookie)).status, 404);
  assert.equal((await request("/notes/updateNote", "PATCH", { noteID, content: "Unauthorized" }, otherCookie)).status, 404);
  const edited = await request("/notes/updateNote", "PATCH", { noteID, content: "Updated and persisted" }, cookie);
  assert.equal(edited.status, 200);
  await disconnectFromDatabase();
  assert.equal((await fetch(`${base}/health`)).status, 503);
  await connectToDatabase(settings.mongoUrl);
  const reloaded = await request("/notes/all-notes", "GET", undefined, cookie);
  assert.equal((await reloaded.json()).userNotes[0].content, "Updated and persisted");
  const logout = await request("/user/logout", "POST", {}, cookie);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie"), /Expires=Thu, 01 Jan 1970/);
  assert.equal((await request("/user/auth")).status, 401);
  const wrong = await request("/user/login", "POST", { username: "synthetic-owner", password: "incorrect" });
  assert.equal(wrong.status, 401);
  const login = await request("/user/login", "POST", { username: "synthetic-owner", password });
  assert.equal(login.status, 200);
  const loginCookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await request(`/notes/deleteNote/${noteID}`, "DELETE", undefined, loginCookie)).status, 200);
  assert.equal((await request(`/notes/deleteNote/${noteID}`, "DELETE", undefined, loginCookie)).status, 404);
  assert.deepEqual((await (await request("/notes/all-notes", "GET", undefined, loginCookie)).json()).userNotes, []);
  // Competing atomic writes must enforce the cap in MongoDB, not just in a mocked query.
  await seedNotes(user._id, Array.from({ length: 199 }, () => ({ title: "Synthetic cap fixture", content: "Disposable local test" })), { replace: true });
  const competing = await Promise.all(["A", "B"].map(title => request("/notes/newNote", "POST", { title, content: "Concurrent synthetic note" }, loginCookie)));
  assert.deepEqual(competing.map(response => response.status).sort(), [201, 409]);
  assert.equal((await notesOf(user._id)).length, 200);

  const deleteBody = { password, confirmDelete: true };
  assert.equal((await request("/user/delete-account", "POST", deleteBody)).status, 401);
  assert.equal((await fetch(base + "/notepad/user/delete-account", {
    method: "POST", headers: { Cookie: loginCookie, "Content-Type": "application/json" },
    body: JSON.stringify(deleteBody),
  })).status, 403);
  assert.equal((await request("/user/delete-account", "POST", { password }, loginCookie)).status, 400);
  assert.equal((await request("/user/delete-account", "POST", { ...deleteBody, username: "synthetic-other" }, loginCookie)).status, 400);
  assert.equal((await request("/user/delete-account", "POST", { ...deleteBody, password: "incorrect" }, loginCookie)).status, 403);
  assert.equal((await notesOf(user._id)).length, 200);
  const deleted = await request("/user/delete-account", "POST", deleteBody, loginCookie);
  assert.equal(deleted.status, 204);
  assert.deepEqual(await notesOf(user._id), []);
  assert.equal(await UserModel.db.db.collection("notes").countDocuments({ ownerId: user._id }), 0);
  assert.match(deleted.headers.get("set-cookie"), /Expires=Thu, 01 Jan 1970/);
  assert.equal(await UserModel.findOne({ username: "synthetic-owner" }), null);
  assert.equal((await request("/user/auth", "GET", undefined, loginCookie)).status, 401);
  assert.equal((await request("/user/auth", "GET", undefined, otherCookie)).status, 200);
  assert.equal(await UserModel.countDocuments({ username: "synthetic-other" }), 1);
});
