import test from "node:test";
import assert from "node:assert/strict";
import { UserModel } from "../../models/user.js";
import { LooseEndMarkModel } from "../../models/loose-end-mark.js";
import { deleteAccount } from "../../utils/account-data.js";
import { createApp } from "../../app.js";
import { PLACES, notesOf, seedNotes, startAtNewLimitWindow, startWorld } from "./helpers.js";

for (const [where, place] of PLACES) test(`library character limit, account cap and account deletion (${where})`, { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { start } = await startWorld(t, place, { maxLibraryChars: 100, maxAccounts: 3 });
  const { call, register } = await start();
  const a = await register("cap-a");
  const owner = (await UserModel.findOne({ username: "cap-a" }))._id;
  const send = (method, path, body) => call(path, { method, body, cookie: a.cookie });
  const create = (content, extra) => send("POST", "/notes/newNote", { title: "t", content, ...extra });

  // Parallel creates cannot pass the total together.
  const raced = await Promise.all([create("a".repeat(60)), create("b".repeat(60))]);
  assert.deepEqual(raced.map(response => response.status).sort(), [201, 409]);
  assert.equal(raced.find(response => response.status === 409).body.code, "LIBRARY_FULL");
  // Characters are counted as code points.
  assert.equal((await create("😀".repeat(40), { reply: "note" })).status, 201);
  assert.equal((await create("x")).body.code, "LIBRARY_FULL");
  const [first] = await notesOf(owner);
  const edit = (content, extra) => send("PATCH", "/notes/updateNote", { noteID: String(first._id), content, ...extra });
  assert.equal((await edit("c".repeat(61), { expectedRevision: 0 })).body.code, "LIBRARY_FULL");
  assert.equal((await edit("c".repeat(60), { expectedRevision: 0 })).status, 200);
  assert.equal((await edit("c".repeat(61), { expectedRevision: 0 })).body.code, "NOTE_CONFLICT");
  assert.equal((await edit("c".repeat(61), { formatting: [] })).body.code, "LIBRARY_FULL");

  // Someone already over the limit can read, edit down and delete, but not grow.
  await seedNotes(owner, [{ title: "old", content: "o".repeat(200) }]);
  assert.equal((await send("GET", "/notes/all-notes")).status, 200);
  assert.equal((await edit("c".repeat(61))).body.code, "LIBRARY_FULL");
  assert.equal((await edit("shorter")).status, 200);
  assert.equal((await send("DELETE", `/notes/deleteNote/${first._id}`)).status, 200);

  // Sign-ups running together cannot pass the account cap.
  const signUp = name => call("/user/register", { method: "POST", body: { name: "n", username: name, password: "a made-up password" } });
  await register("cap-b");
  const together = await Promise.all(["c", "d", "e", "f", "g", "h"].map(name => signUp(`cap-${name}`)));
  assert.ok(together.filter(response => response.status === 201).length <= 1);
  assert.ok(together.every(response => response.status === 201 || (response.status === 403 && response.body.status === "accounts-full")
    // One address gets three places in the password queue.
    || (response.status === 429 && response.body.status === "busy")));
  assert.ok(await UserModel.countDocuments() <= 3);
  while (await UserModel.countDocuments() < 3) assert.equal((await signUp("cap-last")).status, 201);
  const full = await signUp("cap-over");
  assert.deepEqual([full.status, full.body.status, full.headers.get("set-cookie")], [403, "accounts-full", null]);
  assert.equal((await signUp("cap-a")).status, 409);

  // Ticks go with the account, and stay if the account does not.
  await LooseEndMarkModel.create({ _id: "made-up-mark", ownerId: owner, noteId: owner, key: "k" });
  assert.equal(await deleteAccount({ _id: String(owner), password: "not the stored hash" }), false);
  assert.equal(await LooseEndMarkModel.countDocuments({ ownerId: owner }), 1);
  assert.equal((await send("POST", "/user/delete-account", { password: "a made-up password", confirmDelete: true })).status, 204);
  assert.equal(await LooseEndMarkModel.countDocuments({ ownerId: owner }), 0);
  assert.equal(await UserModel.db.db.collection("notes").countDocuments({ ownerId: owner }), 0);
  assert.equal((await signUp("cap-again")).status, 201);
});

test("Turnstile: sign-up, repeated failures for one username, and off without a secret", { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { start, settings } = await startWorld(t);
  const used = new Set();
  const seen = [];
  let down = false;
  // Stands in for the real service: tokens are "action:hostname:number", each good once.
  const turnstileFetch = async (url, options) => {
    seen.push({ url, body: JSON.parse(options.body) });
    if (down) throw new Error("made-up outage");
    const token = seen.at(-1).body.response;
    const [action, hostname] = token.split(":");
    const fresh = !used.has(token) && Boolean(hostname);
    used.add(token);
    return Response.json(fresh ? { success: true, action, hostname } : { success: false, "error-codes": ["timeout-or-duplicate"] });
  };
  let serial = 0;
  const token = (action = "sign-in", hostname = "localhost") => `${action}:${hostname}:${serial++}`;
  const password = "a made-up password";

  const open = await start({ turnstileFetch });
  await open.register("plain");
  for (let i = 0; i < 7; i++) {
    const wrong = await open.call("/user/login", { method: "POST", body: { username: "plain", password: "wrong-one" } });
    assert.deepEqual(wrong.body, { message: "Incorrect password or username" });
  }
  assert.equal(seen.length, 0);
  assert.equal(await UserModel.db.db.collection("rate_limits").countDocuments({ _id: /^login-fail:/ }), 0);

  settings.turnstileSecret = "made-up-secret";
  const one = await start({ turnstileFetch });
  const two = await start({ turnstileFetch });
  const signUp = (username, turnstileToken) => one.call("/user/register", { method: "POST", body: { name: "n", username, password, turnstileToken } });
  assert.equal((await signUp("guarded")).body.status, "turnstile-required");
  for (const bad of [token("sign-in"), token("sign-up", "other.example"), "junk", 7, "x".repeat(3000)]) {
    assert.equal((await signUp("guarded", bad)).body.status, "turnstile-failed", String(bad).slice(0, 40));
  }
  const good = token("sign-up");
  assert.equal((await signUp("guarded", good)).status, 201);
  assert.equal(seen.at(-1).url, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  assert.equal(seen.at(-1).body.secret, "made-up-secret");
  assert.equal((await signUp("guarded-2", good)).body.status, "turnstile-failed");
  down = true;
  assert.deepEqual([(await signUp("guarded-2", token("sign-up"))).status], [503]);
  down = false;
  assert.equal(await UserModel.countDocuments({ username: "guarded-2" }), 0);

  const login = (server, username, secret, turnstileToken) => server.call("/user/login", { method: "POST", body: { username, password: secret, turnstileToken } });
  // Correct passwords never count.
  for (let i = 0; i < 8; i++) assert.equal((await login(one, "guarded", password)).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await login(i % 2 ? one : two, "guarded", "wrong-one")).body.turnstile, undefined);
  assert.equal((await login(one, "guarded", "wrong-one")).body.turnstile, "required");
  const asked = await login(two, "guarded", password);
  assert.deepEqual([asked.status, asked.body.status], [403, "turnstile-required"]);
  assert.equal((await login(two, "guarded", password, token("sign-up"))).body.status, "turnstile-failed");
  // No lockout: the owner gets in by passing the check.
  assert.equal((await login(two, "guarded", password, token())).status, 200);
  assert.equal((await login(one, "guarded", "wrong-one", token())).status, 401);
  // Other usernames are unaffected, and unknown ones are treated the same.
  assert.equal((await login(one, "plain", password)).status, 200);

  // Guesses sent together still get only five free attempts.
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => login(i % 2 ? one : two, "nobody-here", "wrong-one")));
  const replies = code => burst.filter(r => r.status === code).length;
  assert.equal(replies(401) + replies(403) + replies(429), 12);
  assert.ok(replies(401) >= 1 && replies(401) <= 5);
  // A busy refusal compared nothing, so it neither uses up a free attempt nor adds one.
  let compared = replies(401);
  for (let i = 0; i < 6; i++) if ((await login(one, "nobody-here", "wrong-one")).status === 401) compared++;
  assert.equal(compared, 5);
  const stored = await UserModel.db.db.collection("rate_limits").find({ _id: /^login-fail:/ }).toArray();
  assert.ok(stored.length && stored.every(row => !row._id.includes("nobody") && row.expiresAt instanceof Date));
});

test("by default new accounts use the old place and each address gets five sign-ups a day", { timeout: 180000 }, async t => {
  startAtNewLimitWindow(t);
  const { settings } = await startWorld(t);
  async function serve(extra) {
    const server = createApp({ ...settings, ...extra }).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return (username, password = "a made-up password") => fetch(`http://127.0.0.1:${server.address().port}/notepad/user/register`, {
      method: "POST", headers: { Origin: "http://localhost:3000", "X-Notes-Request": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Made up", username, password }),
    });
  }
  const one = await serve();
  const two = await serve({ newAccountStore: 2 });
  // A form that fails validation uses none of the allowance.
  for (let i = 0; i < 3; i++) assert.equal((await one("typo", "short")).status, 422);
  assert.equal((await one("old-place")).status, 201);
  assert.equal((await two("new-place")).status, 201);
  const [old, moved] = await Promise.all(["old-place", "new-place"].map(username => UserModel.collection.findOne({ username })));
  assert.deepEqual([old.notesStore, old.movedAt], [undefined, undefined]);
  assert.equal(moved.notesStore, 2);
  assert.ok(moved.movedAt instanceof Date);
  for (const name of ["three", "four", "five"]) assert.equal((await one(name)).status, 201);
  // Shared by both servers.
  const refused = await two("six");
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  assert.equal(await UserModel.countDocuments({ username: "six" }), 0);
});
