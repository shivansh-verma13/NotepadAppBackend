import { UserModel } from "../models/user.js";
import { RevokedSessionModel } from "../utils/revoked-sessions.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createApp } from "../app.js";
import { readConfig } from "../utils/config.js";
import { COOKIE_NAME } from "../utils/constants.js";
import { createToken } from "../utils/token-manager.js";

const OWNER = "a".repeat(24);
const OTHER = "b".repeat(24);
const NOTE = "1".repeat(24);
const OTHER_NOTE = "2".repeat(24);
const QUESTION = "Which season is the fictional trial?";
const QUOTE = "The trial starts in winter.";
const ORIGIN = "http://localhost:3000";

function previewInput(noteId = NOTE, revision = 2) {
  return { question: QUESTION, selections: [{ noteId, revision, start: 0, end: QUOTE.length }] };
}

async function serve(t, fixture, production = false, liveResearch) {
  const jwtSecret = randomBytes(32).toString("hex");
  const cookieSecret = randomBytes(32).toString("hex");
  const proxySecret = randomBytes(32).toString("hex");
  t.mock.method(UserModel, "findById", () => ({ select: () => ({ lean: async () => ({ name: "Fictional" }) }) }));
  t.mock.method(RevokedSessionModel, "exists", async () => null);
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = jwtSecret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const originDefault = production ? "https://notes.example.test" : ORIGIN;
  const settings = readConfig({
    JWT_SECRET: jwtSecret, COOKIE_SECRET: cookieSecret, NOTES_PROXY_SECRET: proxySecret,
    MONGODB_URL: "mongodb://127.0.0.1/synthetic", FRONTEND_ORIGINS: originDefault,
    NODE_ENV: production ? "production" : "test",
  });
  const server = createApp(settings, { researchFixture: fixture, liveResearch }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  return async (endpoint, { body, owner = OWNER, origin = originDefault, signed = true, writeHeader = true, signal } = {}) => {
    const path = "/notepad/research/" + endpoint;
    const base = "http://127.0.0.1:" + server.address().port;
    const method = body === undefined ? "GET" : "POST";
    const headers = { Origin: origin };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      if (writeHeader) headers["X-Notes-Request"] = "1";
    }
    if (owner) {
      const token = createToken("fictional", owner, "1m");
      const signature = createHmac("sha256", cookieSecret).update(token).digest("base64").replace(/=+$/, "");
      headers.Cookie = COOKIE_NAME + "=" + encodeURIComponent("s:" + token + "." + signature);
    }
    if (signed) {
      const time = String(Date.now());
      const ip = "192.0.2.10";
      headers["X-Notes-Client-IP"] = ip;
      headers["X-Notes-Proxy-Time"] = time;
      headers["X-Notes-Proxy-Signature"] = createHmac("sha256", proxySecret)
        .update(JSON.stringify([time, ip, method, path])).digest("hex");
    }
    const response = await fetch(base + path, {
      method, headers, signal, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), cacheControl: response.headers.get("cache-control") };
  };
}

function fixture() {
  const state = { reads: [], calls: [], adjudications: [], released: 0, revision: 2 };
  const options = {
    fixtureMode: true,
    readOwnedNotes(owner) {
      state.reads.push(owner);
      const id = owner === OWNER ? NOTE : OTHER_NOTE;
      return [{ _id: id, revision: state.revision, content: QUOTE + " An unselected sentence." }];
    },
    fixtureAdapter: {
      kind: "synthetic-fixture",
      answer(payload) {
        state.calls.push(payload);
        const citation = { alias: "source-1", start: 0, end: QUOTE.length, quote: QUOTE };
        const claim = (text, quote = QUOTE) => ({
          kind: "claim", accounts: [{ text, citations: [{ ...citation, quote }] }],
        });
        return JSON.stringify({ items: [
          claim("The trial starts in winter."),
          claim("The trial started last year."),
          claim("The trial starts in spring.", "Wrong quote"),
        ] });
      },
    },
    adjudicate({ candidate }) {
      const text = candidate.accounts[0].text;
      state.adjudications.push(text);
      return text === QUOTE ? "supported" : "unknown";
    },
    reserve() {
      return () => { state.released++; };
    },
  };
  return { options, state };
}

test("normal app reports research unavailable before using any fixture", async t => {
  const request = await serve(t);
  for (const [path, body] of [
    ["capabilities", undefined],
    ["preview", previewInput()],
    ["confirm", { previewId: "a".repeat(43), explicitConsent: true }],
  ]) {
    assert.deepEqual(await request(path, { body }), {
      status: 503, body: { status: "disabled" }, cacheControl: "no-store",
    });
  }
});

test("production configuration declines an injected fixture before reading sources", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options, true);
  assert.equal((await request("capabilities")).status, 503);
  assert.deepEqual((await request("preview", { body: previewInput() })).body, { status: "disabled" });
  assert.deepEqual(state.reads, []);
  assert.deepEqual(state.calls, []);
});

test("research preview goes through proxy, origin, write and authenticated owner checks", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options);
  const body = previewInput();
  assert.equal((await request("capabilities", { owner: null })).status, 401);
  assert.deepEqual((await request("capabilities")).body, { available: true, synthetic: true });
  assert.equal((await request("preview", { body, signed: false })).status, 403);
  assert.equal((await request("preview", { body, origin: "http://localhost:3001" })).status, 403);
  assert.equal((await request("preview", { body, writeHeader: false })).status, 403);
  assert.equal((await request("preview", { body, owner: null })).status, 401);
  assert.equal((await request("preview", { body: { ...body, owner: OTHER } })).status, 400);
  assert.deepEqual(state.reads, []);
  assert.equal((await request("preview", { body: previewInput(OTHER_NOTE) })).status, 404);
  assert.equal((await request("preview", { body: previewInput(NOTE, 1) })).status, 409);
  assert.deepEqual(state.reads, [OWNER, OWNER]);
  assert.deepEqual(state.calls, []);
});

test("only the owner can confirm exact excerpts once, and citation and support checks are separate", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options);
  const preview = await request("preview", { body: previewInput() });
  assert.equal(preview.status, 200);
  assert.equal(preview.cacheControl, "no-store");
  assert.equal(preview.body.synthetic, true);
  assert.equal(preview.body.display.question, QUESTION);
  assert.equal(preview.body.display.destination, "Local synthetic fixture");
  assert.match(preview.body.display.privacyTerms, /No external transfer/);
  assert.deepEqual(preview.body.display.excerpts, [
    { alias: "source-1", noteId: NOTE, revision: 2, start: 0, end: QUOTE.length, quote: QUOTE },
  ]);
  const { previewId } = preview.body;
  assert.match(previewId, /^[a-zA-Z0-9_-]{43}$/);
  const body = { previewId, explicitConsent: true };
  assert.deepEqual((await request("confirm", { body, owner: OTHER })).body, { status: "preview-expired" });
  assert.deepEqual((await request("confirm", { body: { ...body, explicitConsent: false } })).body,
    { status: "consent-required" });
  assert.deepEqual(state.calls, []);
  const responses = await Promise.all([request("confirm", { body }), request("confirm", { body })]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 410]);
  const [success] = responses.filter(result => result.status === 200);
  assert.equal(success.cacheControl, "no-store");
  assert.equal(success.body.status, "answered");
  assert.equal(success.body.synthetic, true);
  assert.deepEqual(success.body.items, [{
    kind: "claim", support: "supported", accounts: [{
      text: QUOTE, citations: [{ noteId: NOTE, revision: 2, start: 0, end: QUOTE.length, quote: QUOTE }],
    }],
  }]);
  assert.equal(success.body.omitted, 2);
  assert.deepEqual(state.adjudications, [QUOTE, "The trial started last year."]);
  assert.deepEqual(state.calls, [{ question: QUESTION, excerpts: [{ alias: "source-1", quote: QUOTE }] }]);
  assert.equal(state.released, 1);
});

test("changed source rejects confirmation and the preview cannot be reused", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options);
  const { body: { previewId } } = await request("preview", { body: previewInput() });
  const body = { previewId, explicitConsent: true };
  state.revision++;
  assert.deepEqual((await request("confirm", { body })).body, { status: "source-changed" });
  state.revision--;
  assert.deepEqual((await request("confirm", { body })).body, { status: "preview-expired" });
  assert.deepEqual(state.calls, []);
  assert.equal(state.released, 1);
});

test("per-owner preview cap bounds storage and consuming a preview opens capacity", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options);
  const first = await request("preview", { body: previewInput() });
  assert.equal((await request("preview", { body: previewInput() })).status, 200);
  assert.equal((await request("preview", { body: previewInput() })).status, 429);
  assert.equal(state.reads.length, 2);
  assert.equal((await request("confirm", { body: { previewId: first.body.previewId, explicitConsent: true } })).status, 200);
  assert.equal((await request("preview", { body: previewInput() })).status, 200);
});

test("a disconnected confirmation cancels synthetic work and releases the reservation", async t => {
  const { options, state } = fixture();
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  let answerSignal;
  options.fixtureAdapter.answer = (_payload, { signal }) => {
    answerSignal = signal;
    entered.resolve();
    return new Promise(() => {});
  };
  options.reserve = () => released.resolve;
  const request = await serve(t, options);
  const { body: { previewId } } = await request("preview", { body: previewInput() });
  const body = { previewId, explicitConsent: true };
  const controller = new AbortController();
  const confirm = assert.rejects(request("confirm", { body, signal: controller.signal }), { name: "AbortError" });
  await entered.promise;
  controller.abort();
  await Promise.all([confirm, released.promise]);
  assert.equal(answerSignal.aborted, true);
  assert.equal(answerSignal.reason, "cancelled");
  assert.deepEqual((await request("confirm", { body })).body, { status: "preview-expired" });
  assert.deepEqual(state.adjudications, []);
});

test("production mode exposes the live pilot only to the approved signed-in owner", async t => {
  const { options, state } = fixture();
  const request = await serve(t, undefined, true, {
    ...options,
    liveProvider: { destination: "Fictional live endpoint", privacyTerms: "Fictional test only" },
    adapter: options.fixtureAdapter,
    ownerId: OWNER,
  });
  assert.equal((await request("capabilities", { owner: null })).status, 401);
  assert.equal((await request("capabilities", { owner: OTHER })).status, 503);
  assert.deepEqual((await request("capabilities")).body, { available: true, synthetic: false });
  assert.equal((await request("preview", { body: previewInput(), owner: OTHER })).status, 503);
  assert.deepEqual(state.reads, []);
  const preview = await request("preview", { body: previewInput() });
  assert.equal(preview.body.synthetic, false);
  assert.equal(preview.body.display.excerpts[0].quote, QUOTE);
  const body = { previewId: preview.body.previewId, explicitConsent: true };
  assert.equal((await request("confirm", { body, owner: OTHER })).status, 503);
  assert.equal((await request("confirm", { body: { ...body, explicitConsent: false } })).status, 400);
  assert.deepEqual(state.calls, []);
  const answer = await request("confirm", { body });
  assert.equal(answer.body.synthetic, false);
  assert.equal(answer.body.items[0].accounts[0].citations[0].quote, QUOTE);
  assert.equal((await request("confirm", { body })).status, 410);
  assert.equal(state.calls.length, 1);
});

test("only the summary intent accepts the fixed instruction and echoes its intent", async t => {
  const { options, state } = fixture();
  const request = await serve(t, options);
  const body = { ...previewInput(), question: "Summarize the selected excerpts.", intent: "summary" };
  for (const invalid of [{ ...body, question: QUESTION }, { ...body, intent: "question" }, { ...body, pdf: "raw input" }]) {
    assert.deepEqual((await request("preview", { body: invalid })).body, { status: "invalid-input" });
  }
  assert.deepEqual(state.reads, []);

  const preview = await request("preview", { body });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.intent, "summary");
  assert.equal(preview.body.display.question, body.question);
  assert.deepEqual(state.calls, []);
  const confirmation = { previewId: preview.body.previewId, explicitConsent: true };
  assert.equal((await request("confirm", { owner: OTHER, body: confirmation })).status, 410);
  assert.equal((await request("confirm", { body: { ...confirmation, intent: "summary" } })).status, 400);
  assert.deepEqual(state.calls, []);
  const result = await request("confirm", { body: confirmation });
  assert.equal(result.body.intent, "summary");
  assert.equal(result.body.items[0].accounts[0].citations[0].quote, QUOTE);
  assert.equal(state.calls.length, 1);
  assert.equal((await request("confirm", { body: confirmation })).status, 410);
});

test("summary capability is advertised to the configured live owner only", async t => {
  const { options } = fixture();
  const liveResearch = {
    readOwnedNotes: options.readOwnedNotes,
    liveProvider: { destination: "Fictional HTTP endpoint", privacyTerms: "Fictional test terms." },
    adapter: { ...options.fixtureAdapter, supportsSummary: true },
    adjudicate: options.adjudicate,
    reserve: options.reserve,
    ownerId: OWNER,
  };
  const request = await serve(t, undefined, true, liveResearch);
  assert.deepEqual((await request("capabilities")).body, { available: true, synthetic: false, summary: true });
  assert.deepEqual((await request("capabilities", { owner: OTHER })).body, { status: "disabled" });
});
