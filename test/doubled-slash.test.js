import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../app.js";

test("a doubled slash cannot skip the sign-up pause or the route limits", async t => {
  const origin = "http://localhost:3000";
  const app = createApp({ origins: [origin], cookieOptions: {}, cookieSecret: "x".repeat(32), registrationPaused: true });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  for (const path of ["/notepad//user/register", "/notepad//user/login", "/notepad/user//delete-account", "//notepad/user/register"]) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: "POST", headers: { Origin: origin, "X-Notes-Request": "1", "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, 404, path);
  }
});
