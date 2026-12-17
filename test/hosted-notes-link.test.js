import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const script=readFileSync(new URL("../staging/notes-review/popup.js",import.meta.url),"utf8");
const note="0123456789abcdef01234567";
const other="fedcba9876543210fedcba98";
const origin="https://videomeet-notes-rehearsal.onrender.com";
const video="https://videomeet-ai-staging.onrender.com";
const records=[{_id:note,title:"Fictional recap",content:"Orchard on Friday"},{_id:other,title:"Private second note",content:"Leave out"}];

async function open(path,rows,reply={noteId:note}){
  const dom={}, listeners={}, requests=[];
  const element=id=>dom[id]??={hidden:true,textContent:"",addEventListener:(key,cb)=>{listeners[id+key]=cb;}};
  const opener={postMessage(){}};
  const location=new URL(path,origin);
  runInNewContext(script,{URL,location,document:{getElementById:element},window:{opener,addEventListener:(key,cb)=>{listeners[key]=cb;}},fetch:async path=>{
    requests.push(path);
    const json=path.endsWith("preview")?{notesAccount:"fictional-user",draft:{title:"Fictional recap",body:"Orchard on Friday"}}:path.endsWith("confirm")?reply:{userNotes:rows};
    return {status:200,json:async()=>json};
  }});
  if(location.pathname==="/export/meeting")listeners.message({origin:video,source:opener,data:{type:"notes-export:request",proof:"x".repeat(43)}});
  await new Promise(resolve=>setImmediate(resolve));
  return {element,listeners,requests};
}

test("save renders an exact same-origin link; the selected note alone opens",async()=>{
  const handoff=await open("/export/meeting",records,{noteId:note,url:"https://elsewhere.invalid/"});
  assert.match(handoff.element("status").textContent,/Review this recap/);
  await handoff.listeners.saveclick();
  const link=handoff.element("saved");
  assert.equal(link.href,"/notes?note="+note);
  const notes=await open(link.href,records);
  assert.equal(notes.element("library").textContent,"Fictional recap\nOrchard on Friday");
  assert.deepEqual(notes.requests,["/notepad/notes/all-notes"]);
});

test("foreign, invalid, or ambiguous IDs show no note from the signed-in account",async()=>{
  for(const query of [note,"unknown",note+"&note="+other]){
    const notes=await open("/notes?note="+query,[records[1]]);
    assert.equal(notes.element("library").textContent,"");
    assert.match(notes.element("status").textContent,/not available/);
  }
  const invalid=await open("/export/meeting",records,{noteId:"outside"});
  await invalid.listeners.saveclick();
  assert.equal(invalid.element("saved").href,"/notes");
});
