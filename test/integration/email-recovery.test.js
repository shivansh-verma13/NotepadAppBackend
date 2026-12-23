import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { hash } from "bcrypt";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { UserModel } from "../../models/user.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";

test("verified-email lifecycle with captured mail and MongoDB", { timeout: 180000 }, async t => {
  const db = await MongoMemoryServer.create();
  t.after(() => db.stop());
  const secret = () => randomBytes(32).toString("hex");
  process.env.JWT_SECRET = secret();
  const origin = "http://localhost:3000";
  const emailOrigin = "https://notes.example.test";
  const settings = readConfig({ NODE_ENV: "test", MONGODB_URL: db.getUri(), JWT_SECRET: process.env.JWT_SECRET, COOKIE_SECRET: secret(), FRONTEND_ORIGINS: origin });
  await connectToDatabase(settings.mongoUrl);
  t.after(() => disconnectFromDatabase());
  const sent = [];
  const deferred = [];
  let now = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 36 * 3_600_000;
  const server = createApp(settings, { emailRecoveryFixture: {
    config: { origin: emailOrigin }, dailyLimit: 3, send: async msg => { sent.push(msg); }, now: () => now, defer: job => deferred.push(job),
  } }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const path = "http://127.0.0.1:" + server.address().port + "/notepad/";
  const request = (name, body, cookie) => fetch(path + name, {
    method: body === undefined ? "GET" : "POST",
    headers: { Origin: origin, "X-Notes-Request": "1", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const emailCall = (name, body, cookie) => request("user/email-recovery/" + name, body, cookie);
  const oldPassword = "Synthetic original password";
  const newPassword = "Synthetic replacement password";
  const username = "same-fixture";
  const email = "Owner+notes@example.test";
  const passHash = await hash(oldPassword, 10);
  const [owner, duplicate] = await UserModel.create([{ name: "Owner", username, password: passHash }, { name: "Other", username, password: passHash }]);
  const login = pw => request("user/login", { username, password: pw, accountId: owner.id });
  const cookie = (await login(oldPassword)).headers.get("set-cookie").split(";")[0];
  const linkFrom = message => {
    const link = new URL(message.text.match(/^https:\/\/[^\s]+/m)[0]);
    assert.equal(link.origin, emailOrigin);
    assert.equal(link.pathname, "/account/recovery");
    assert.ok(!link.searchParams.has("token"));
    return new URLSearchParams(link.hash.slice(1)).get("token");
  };
  const requestLink = async (data) => {
    const res = await emailCall("request-reset", data);
    assert.equal(res.status, 202);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const reply = await res.json();
    while (deferred.length) await deferred.shift()();
    return reply;
  };

  assert.deepEqual(await (await emailCall("settings", undefined, cookie)).json(), { enabled: true, email: null });
  assert.equal((await emailCall("enroll", { email, password: oldPassword })).status, 401);
  assert.equal((await emailCall("enroll", { email, password: "synthetic incorrect password" }, cookie)).status, 401);
  assert.equal((await emailCall("enroll", { email, password: oldPassword }, cookie)).status, 202);
  assert.equal((await emailCall("enroll", { email, password: oldPassword }, cookie)).status, 429);
  assert.equal(sent.length, 1);
  const verify = linkFrom(sent[0]);
  const before = await UserModel.collection.findOne({ _id: owner._id });
  assert.equal(before.verifiedRecoveryEmail, undefined);
  assert.equal(before.pendingRecoveryEmail.digest, createHash("sha256").update(verify).digest("hex"));

  const unknownMessage = await requestLink({ username: "not-a-user", email });
  assert.deepEqual(await requestLink({ username, email }), unknownMessage);
  assert.equal(sent.length, 1);
  assert.equal((await emailCall("verify", { token: verify })).status, 200);
  assert.equal((await emailCall("verify", { token: verify })).status, 400);
  assert.deepEqual(await (await emailCall("settings", undefined, cookie)).json(), { enabled: true, email });
  assert.equal((await UserModel.collection.findOne({ _id: duplicate._id })).verifiedRecoveryEmail, undefined);

  assert.deepEqual(await requestLink({ username, email }), unknownMessage);
  assert.equal(sent.length, 2);
  const expired = linkFrom(sent[1]);
  const claimed = await UserModel.collection.findOne({ _id: owner._id });
  assert.equal(claimed.emailReset.digest, createHash("sha256").update(expired).digest("hex"));
  await requestLink({ username, email });
  assert.equal(sent.length, 2);
  now += 31 * 60 * 1000;
  assert.equal((await emailCall("confirm-reset", { token: expired, newPassword })).status, 400);
  await requestLink({ username, email });
  assert.equal(sent.length, 3);
  const reset = linkFrom(sent[2]);
  now += 4 * 60 * 1000;
  // Shared with enrollment; the cap cannot reveal whether a mailbox matches on reset.
  assert.deepEqual(await requestLink({ username, email }), unknownMessage);
  assert.equal((await emailCall("enroll", { email: "other@example.test", password: oldPassword }, cookie)).status, 503);
  assert.equal(sent.length, 3);
  await UserModel.collection.updateOne({ _id: owner._id }, { $set: { recoveryDigest: "made-up-old-code" } });
  const replies = await Promise.all([1, 2].map(() => emailCall("confirm-reset", { token: reset, newPassword })));
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 400]);
  assert.equal((await emailCall("confirm-reset", { token: reset, newPassword })).status, 400);
  assert.equal((await request("user/auth", undefined, cookie)).status, 401);
  assert.equal((await login(oldPassword)).status, 401);
  assert.equal((await login(newPassword)).status, 200);
  assert.equal((await UserModel.collection.findOne({ _id: owner._id })).recoveryDigest, undefined);
});
