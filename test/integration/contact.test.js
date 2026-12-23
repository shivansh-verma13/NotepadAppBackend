import test from "node:test";
import assert from "node:assert/strict";
import { ContactMessageModel } from "../../models/contact-message.js";
import { UserModel } from "../../models/user.js";
import { findOwnerId } from "../../utils/owner.js";
import { readConfig } from "../../utils/config.js";
import { createContactAlert } from "../../utils/contact-alert.js";
import { startWorld } from "./helpers.js";

test("nobody can sign up under the owner's configured name", async t => {
  const world = await startWorld(t, 2, { reservedUsernames: ["madeupowner"] });
  const app = await world.start();
  const signUp = username => app.call("/user/register", { method: "POST", body: { name: "n", username, password: "a made-up password" } });
  for (const username of ["madeupowner", " madeupowner "]) assert.equal((await signUp(username)).status, 409);
  assert.equal((await signUp("madeupother")).status, 201);
  assert.deepEqual(readConfig({ JWT_SECRET: "x".repeat(32), COOKIE_SECRET: "x".repeat(32), MONGODB_URL: "mongodb://127.0.0.1/x",
    NOTES_OWNER_USERNAME: " madeupowner " }).reservedUsernames, ["madeupowner"]);
});

test("anyone can write; only the owner can read and delete", async t => {
  const settings = {};
  const world = await startWorld(t, 2, settings);
  const first = await world.start();
  await first.register("madeupowner");
  const ownerId = await findOwnerId({ NOTES_OWNER_USERNAME: "madeupowner" });
  assert.equal(ownerId, String((await UserModel.findOne({ username: "madeupowner" }))._id));
  assert.equal(await findOwnerId({ NOTES_OWNER_USERNAME: "nobody" }), undefined);

  world.settings.ownerId = ownerId;
  const app = await world.start();
  const login = await app.call("/user/login", { method: "POST", body: { username: "madeupowner", password: "a made-up password" } });
  assert.equal(login.body.inbox, true);
  const owner = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await app.call("/user/auth", { cookie: owner })).body.inbox, true);
  const other = await app.register("madeupother");
  assert.equal((await app.call("/user/auth", { cookie: other.cookie })).body.inbox, undefined);

  for (const body of [{}, { message: "  " }, { message: "x".repeat(2001) }, { message: "hi", extra: 1 }, { message: { $gt: "" } }]) {
    assert.equal((await app.call("/contact", { method: "POST", body })).status, 400);
  }
  assert.equal((await app.call("/contact", { method: "POST", body: { message: " A made-up question ", reply: "made@up.test" } })).status, 201);

  assert.equal((await app.call("/contact/messages")).status, 401);
  assert.equal((await app.call("/contact/messages", { cookie: other.cookie })).status, 404);
  const inbox = await app.call("/contact/messages", { cookie: owner });
  assert.equal(inbox.body.total, 1);
  assert.equal(inbox.body.messages[0].message, "A made-up question");
  assert.equal(inbox.body.messages[0].reply, "made@up.test");

  const id = inbox.body.messages[0]._id;
  assert.equal((await app.call(`/contact/messages/${id}`, { method: "DELETE", cookie: other.cookie })).status, 404);
  assert.equal((await app.call(`/contact/messages/${id}`, { method: "DELETE", cookie: owner })).status, 204);
  assert.equal((await ContactMessageModel.countDocuments()), 0);

  // Messages past their keeping time are gone even without the expiry index.
  await ContactMessageModel.create({ message: "old", createdAt: new Date(Date.now() - 91 * 24 * 60 * 60 * 1000) });
  assert.equal((await app.call("/contact/messages", { cookie: owner })).body.total, 0);

  // Five a day from one address.
  const statuses = [];
  for (let i = 0; i < 5; i += 1) statuses.push((await app.call("/contact", { method: "POST", body: { message: "again" } })).status);
  assert.deepEqual(statuses, [201, 201, 201, 201, 429]);

  // Messages arriving together still make one email.
  let emails = 0;
  const alert = createContactAlert({ settings: { origins: ["https://notes.example"] },
    env: { NOTES_ALERT_EMAIL: "owner@example.test", NOTES_RECOVERY_FROM: "notes@example.test", NOTES_RECOVERY_PROVIDER: "brevo",
      NOTES_RECOVERY_BREVO_KEY: "made-up-key", NOTES_RECOVERY_ORIGIN: "https://notes.example" },
    fetchRequest: async () => { emails += 1; await new Promise(resolve => setTimeout(resolve, 50)); return { ok: true }; } });
  await Promise.all([alert(), alert(), alert(), alert()]);
  await alert();
  assert.equal(emails, 1);
});
