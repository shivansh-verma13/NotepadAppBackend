const parentOrigin="https://videomeet-ai-staging.onrender.com";
const originalOpener=window.opener;
const status=document.getElementById("status"), login=document.getElementById("sign-in");
const review=document.getElementById("review"), logout=document.getElementById("logout");
const saved=document.getElementById("saved");
const noteId=/^[a-f0-9]{24}$/;
let proof, busy=false, tabTransfer=false;
const update=text=>{status.textContent=text;};
async function request(path,body){
  const response=await fetch("/notepad"+path,{method:body===undefined?"GET":"POST",credentials:"same-origin",
    headers:{"content-type":"application/json","X-Notes-Request":"1"},body:body===undefined?undefined:JSON.stringify(body)});
  return {code:response.status,data:await response.json().catch(()=>null)};
}
const tell=outcome=>originalOpener?.postMessage({type:"notes-export:result",outcome},parentOrigin);
async function claimTransfer(){
  const {code,data}=await request("/rehearsal/claim-recap",{});
  if(code===404)return false;
  tabTransfer=true;
  if(code===401){
    review.hidden=true;login.hidden=false;update("Sign in separately to Notes to review this recap.");
    return true;
  }
  if(code!==200||!/^[-_A-Za-z0-9]{43}$/.test(data?.proof??"")){
    update("This handoff is no longer available. Return to VideoMeet to try again.");
    return true;
  }
  proof=data.proof;await preview();return true;
}
async function preview(){
  if(!proof){login.hidden=false;return;}
  const {code,data}=await request("/notes-export/preview",{proof});
  if(code===401){review.hidden=true;login.hidden=false;update("Sign in separately to Notes to review this recap.");return;}
  if(code!==200){proof=undefined;review.hidden=true;update("This recap is no longer available.");tell("expired");return;}
  login.hidden=true;review.hidden=false;logout.hidden=true;
  document.getElementById("account").textContent="Notes account: "+data.notesAccount;
  document.getElementById("recap").textContent=data.draft.title+"\n\n"+data.draft.body;
  update("Review this recap before choosing Save or Leave in VideoMeet.");
}
async function library(){
  const {code,data}=await request("/notes/all-notes");
  if(code!==200){login.hidden=false;logout.hidden=true;update("Sign in to view the fictional Notes library.");return;}
  login.hidden=true;logout.hidden=false;
  const output=document.getElementById("library");
  const query=new URL(location.href).searchParams.getAll("note");
  if(query.length){
    const note=query.length===1&&noteId.test(query[0])&&data.userNotes.find(row=>row._id===query[0]);
    update(note?"Saved recap":"This note is not available in this Notes account.");
    output.textContent=note?note.title+"\n"+note.content:"";
    return;
  }
  update("Fictional Notes library");
  output.textContent=data.userNotes.map(row=>row.title+"\n"+row.content).join("\n\n");
}
login.addEventListener("submit",async event=>{
  event.preventDefault();
  if(busy)return;
  busy=true;
  try{
    const credentials=Object.fromEntries(new FormData(login));
    const action=event.submitter?.value==="register"?"register":"login";
    const {code}=await request("/user/"+action,credentials);
    login.elements.password.value="";
    if(code!==200&&code!==201){update("Notes sign-in did not complete.");return;}
    if(location.pathname==="/notes")await library();else if(tabTransfer&&!proof)await claimTransfer();else await preview();
  }catch{update("Notes could not complete sign-in.");}finally{busy=false;}
});
logout.addEventListener("click",async ()=>{
  await request("/user/logout",{});
  document.getElementById("library").textContent="";
  await library();
});
for(const [button,operation] of [["save","confirm"],["decline","decline"]]){
  document.getElementById(button).addEventListener("click",async()=>{
    if(!proof||busy)return;
    busy=true;
    try{
      const {code,data}=await request("/notes-export/"+operation,{proof,...(operation==="confirm"?{consent:"save-this-recap"}:{})});
      if(code!==200||(operation==="decline"&&data?.declined!==true)){update(code===410?"This recap is no longer available.":"Notes did not confirm the request.");return;}
      proof=undefined;review.hidden=true;
      if(operation==="confirm"){
        saved.href=typeof data?.noteId==="string"&&noteId.test(data.noteId)?"/notes?note="+data.noteId:"/notes";
        saved.hidden=false;update("Saved to the separate fictional Notes account.");tell("saved");
      }
      else{update("Left in VideoMeet. Nothing was saved.");tell("declined");}
    }catch{update("Notes could not complete the request. Try again.");}finally{busy=false;}
  });
}
function watchLegacyPopup(){
  if(!originalOpener){update("Open the recap from VideoMeet.");return;}
  update("Waiting for VideoMeet…");
  let received=false;
  window.addEventListener("message",event=>{
    const message=event.data;
    if(received||event.origin!==parentOrigin||event.source!==originalOpener||
        message?.type!=="notes-export:request"||typeof message.proof!=="string"||!/^[a-zA-Z0-9_-]{43}$/.test(message.proof))return;
    received=true;proof=message.proof;void preview().catch(()=>update("Notes could not preview this recap."));
  });
  originalOpener.postMessage({type:"notes-export:ready"},parentOrigin);
}
if(location.pathname==="/notes"){void library().catch(()=>update("Notes is unavailable."));}
else void claimTransfer().then(found=>{if(!found)watchLegacyPopup();})
  .catch(()=>update("Notes could not open this recap."));
