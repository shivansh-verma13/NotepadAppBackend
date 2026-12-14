import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRecoveryEmail, readEmailRecoveryConfig, createRecoveryMailer } from "../routes/emailRecoveryRoutes.js";

test("email validation preserves mailbox aliases and local-part case", () => {
  assert.equal(normalizeRecoveryEmail(" Example+notes@EXAMPLE.TEST "), "Example+notes@example.test");
  for (const value of [null, {}, "a", "a@localhost", "a..b@example.test", "a@example.-test", "a@example.test\r\nBcc: a@example.test"]) {
    assert.equal(normalizeRecoveryEmail(value), null);
  }
});

test("safe configuration requires the application's HTTPS origin and all provider inputs", () => {
  const origins = ["https://notes.example.test"];
  const valid = { NOTES_RECOVERY_ORIGIN: origins[0], NOTES_RECOVERY_FROM: "notes@example.test", NOTES_RECOVERY_RESEND_KEY: "fixture-only" };
  assert.equal(readEmailRecoveryConfig({ origins }, valid)?.origin, origins[0]);
  for (const origin of ["https://other.example.test", origins[0] + "/auth", origins[0] + "?x=x", "http://notes.example.test"]) {
    assert.equal(readEmailRecoveryConfig({ origins }, { ...valid, NOTES_RECOVERY_ORIGIN: origin }), null);
  }
  assert.equal(readEmailRecoveryConfig({ origins }, {}), null);
});

test("mailer uses a fixed Resend API endpoint with no redirects and redacts failures", async () => {
  const captured = [];
  const config = { key: "fixture-only", from: "notes@example.test" };
  const attempt = createRecoveryMailer(config, async (url, opts) => {
    captured.push({ url, opts });
    return new Response("Do not log this response", { status: 422 });
  });
  await assert.rejects(attempt({ to: "receiver@example.test", subject: "Fixture", text: "Synthetic request" }), /^Error: Recovery message delivery failed$/);
  assert.equal(captured[0].url, "https://api.resend.com/emails");
  assert.equal(captured[0].opts.redirect, "error");
  assert.equal(captured[0].opts.headers.Authorization, "Bearer fixture-only");
  assert.deepEqual(JSON.parse(captured[0].opts.body), { from: config.from, to: ["receiver@example.test"], subject: "Fixture", text: "Synthetic request" });
});

test("Brevo is opt-in, and a missing Brevo key never falls back to Resend", () => {
  const origin = "https://notes.example.test";
  const env = { NOTES_RECOVERY_ORIGIN: origin, NOTES_RECOVERY_FROM: "notes@example.test", NOTES_RECOVERY_PROVIDER: "brevo", NOTES_RECOVERY_RESEND_KEY: "not-for-brevo" };
  assert.equal(readEmailRecoveryConfig({ origins: [origin] }, env), null);
  assert.equal(readEmailRecoveryConfig({ origins: [origin] }, { ...env, NOTES_RECOVERY_PROVIDER: "other" }), null);
  assert.deepEqual(readEmailRecoveryConfig({ origins: [origin] }, { ...env, NOTES_RECOVERY_BREVO_KEY: "fixture-only" }), {
    origin, provider: "brevo", from: "notes@example.test", key: "fixture-only",
  });
});

test("Brevo sends plain text with tracking consent off through the fixed endpoint", async () => {
  const config = { provider: "brevo", key: "fixture-only", from: "notes@example.test" };
  const attempt = createRecoveryMailer(config, async (url, opts) => {
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers["api-key"], "fixture-only");
    assert.equal(opts.headers.Authorization, undefined);
    assert.deepEqual(JSON.parse(opts.body), {
      sender: { name: "Notes", email: "notes@example.test" },
      to: [{ email: "receiver@example.test", contactPixelTrackingConsent: false }],
      subject: "Fixture", textContent: "Synthetic request",
    });
    return new Response("synthetic", { status: 201 });
  });
  await attempt({ to: "receiver@example.test", subject: "Fixture", text: "Synthetic request" });
});

test("Mailjet requires both API credentials and does not fall back to another provider", () => {
  const origin = "https://notes.example.test";
  const env = {
    NOTES_RECOVERY_ORIGIN: origin, NOTES_RECOVERY_FROM: "notes@example.test", NOTES_RECOVERY_PROVIDER: "mailjet",
    NOTES_RECOVERY_RESEND_KEY: "unused", NOTES_RECOVERY_MAILJET_KEY: "fixture-key",
  };
  assert.equal(readEmailRecoveryConfig({ origins: [origin] }, env), null);
  assert.equal(readEmailRecoveryConfig({ origins: [origin] }, { ...env, NOTES_RECOVERY_MAILJET_KEY: "", NOTES_RECOVERY_MAILJET_SECRET: "fixture-secret" }), null);
  assert.deepEqual(readEmailRecoveryConfig({ origins: [origin] }, { ...env, NOTES_RECOVERY_MAILJET_SECRET: "fixture-secret" }), {
    origin, provider: "mailjet", from: "notes@example.test", key: "fixture-key", secret: "fixture-secret",
  });
});

test("Mailjet posts plain text over HTTPS, disables tracking and checks the per-message result", async () => {
  const config = { provider: "mailjet", from: "notes@example.test", key: "fixture-key", secret: "fixture-secret" };
  const message = { to: "receiver@example.test", subject: "Fixture", text: "https://notes.example.test/account/recovery?action=reset#token=sample" };
  const successes = [new Response(JSON.stringify({ Messages: [{ Status: "success" }] }))];
  const errors = [
    new Response(JSON.stringify({ Messages: [{ Status: "error", Errors: ["private details"] }] })),
    new Response("not json"),
    new Response("private details", { status: 403 }),
  ];
  for (const response of [...successes, ...errors]) {
    const attempt = createRecoveryMailer(config, async (url, opts) => {
      assert.equal(url, "https://api.mailjet.com/v3.1/send");
      assert.equal(opts.redirect, "error");
      assert.equal(opts.headers.Authorization, "Basic " + Buffer.from("fixture-key:fixture-secret").toString("base64"));
      assert.deepEqual(JSON.parse(opts.body), { Messages: [{
        From: { Email: config.from, Name: "Notes" },
        To: [{ Email: message.to }],
        Subject: message.subject, TextPart: message.text, TrackOpens: "disabled", TrackClicks: "disabled",
      }] });
      return response;
    });
    if (successes.includes(response)) await attempt(message);
    else await assert.rejects(attempt(message), /^Error: Recovery message delivery failed$/);
  }
});
