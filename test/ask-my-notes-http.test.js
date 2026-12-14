import { UserModel } from "../models/user.js";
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

async function serve(t, fixture, production = false) {
  const jwtSecret = randomBytes(32).toString("hex");
  const cookieSecret = randomBytes(32).toString("hex");
  const proxySecret = randomBytes(32).toString("hex");
  t.mock.method(UserModel, "findById", () => ({ select: () => ({ lean: async () => ({ name: "Fictional" }) }) }));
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
  const server = createApp(settings, { askMyNotesFixture: fixture }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  return async (endpoint, { body, owner = OWNER, origin = originDefault, signed = true, writeHeader = true, signal } = {}) => {
    const path = "/notepad/ask-my-notes/" + endpoint;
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
    return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text(), cacheControl: response.headers.get("cache-control") };
  };
}


import {createRevisionCatalog} from "../utils/notes-revision-catalog.js";
import {askMyNotes} from "../controllers/ask-my-notes.js";

function fixture() {
  const catalog=createRevisionCatalog(),now=() => Date.parse("2026-12-14");
  const service=askMyNotes({state:catalog.state,snapshots:catalog.snapshots,now,embed:async()=>[1,0],
    candidates:async()=>[{ownerId:OWNER,noteId:NOTE,revision:2,chunkId:"launch",score:.95},
      {ownerId:OTHER,noteId:OTHER_NOTE,revision:1,chunkId:"launch",score:1}],
    drafts:{saveApprovedOnce:()=>{throw Error("The pilot may not save");}}
  });
  return {catalog,service,eligible:()=>true};
}

test("pilot verifies session, opt-in, current scope, exact citations, deletion and no save route", async t=>{
  const f=fixture(), request=await serve(t,f);
  assert.equal((await request("status",{owner:null})).status,401);
  assert.equal((await request("search",{body:{query:QUESTION}})).status,403);
  assert.equal((await request("consent",{body:{enabled:true},writeHeader:false})).status,403);
  assert.equal((await request("consent",{body:{enabled:true}})).body.enabled,true);
  assert.equal((await request("consent",{owner:OTHER,body:{enabled:true}})).body.enabled,true);
  for (const [ownerId,noteId,revision,text] of [[OWNER,NOTE,1,"Old fiction."],[OWNER,NOTE,2,QUOTE],[OTHER,OTHER_NOTE,1,"Unrelated fiction."]]) {
    f.catalog.record({ownerId,noteId,revision,updatedAt:"2026-12-14",chunks:[{chunkId:"launch",text}]});
  }
  const search=await request("search",{body:{query:QUESTION}});
  assert.equal(search.cacheControl,"no-store");
  assert.deepEqual(search.body.hits.map(h=>h.excerpt),[QUOTE]);
  const ref={type:"noteRevision",noteId:NOTE,revision:1,chunkId:"launch"};
  assert.equal((await request("citation",{body:ref})).body.source.text,"Old fiction.");
  assert.equal((await request("citation",{body:ref,owner:OTHER})).status,404);
  const draft=(await request("draft",{body:{query:QUESTION}})).body.draft;
  assert.equal(draft.sources[0].revision,2);
  assert.equal((await request("save",{body:{proposalId:draft.proposalId}})).status,404);
  await request("consent",{body:{enabled:false}});
  assert.equal((await request("citation",{body:ref})).status,403);
});

test("pilot is unmounted without a fixture", async t=>{
  const defaultRequest=await serve(t,undefined);
  assert.equal((await defaultRequest("status")).status,404);
});

test("production ignores the Ask My Notes fixture", async t=>{
  const request=await serve(t,fixture(),true);
  assert.equal((await request("status")).status,404);
});
