import { SHARING_CSS } from "./sharing-style.js";

// Signup alone can enumerate homes and save the choice. This same-tab flow
// keeps the account and candidates off tenant origins and out of redirects.
const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Sharing home</title>
<link rel="stylesheet" href="/sharing.css"></head>
<body><main class="hm-wrap"><div class="hm-brand"><img width="20" height="20" alt="" src="/favicon.svg">Open Artifacts <small></small></div>
<section id="home" class="s-card hm"></section></main>
<script src="/sharing.js"></script></body></html>`;

export function sharingAsset(path: string) {
  const [body, type] =
    path === "/sharing"
      ? [HTML, "text/html"]
      : path === "/sharing.js"
        ? [JS, "text/javascript"]
        : [SHARING_CSS, "text/css"];
  return new Response(body, {
    headers: {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

const JS = String.raw`(function(){
"use strict";
const root=document.getElementById("home");
document.querySelector(".hm-brand small").textContent=location.host;
const storage="oa.sharing.move";
let account, choices, current, selected, title, body, footer;
function node(tag,cls,text){
 const el=document.createElement(tag);
 if(cls)el.className=cls;
 if(text)el.textContent=text;
 return el;
}
function card(label,intro,identity){
 body=node("div","s-card-bd");
 if(identity&&account)body.append(node("div","hm-note",account.email));
 const top=node("div");
 title=node("h2","s-title",label);
 title.tabIndex=-1;
 top.append(title);
 if(intro)top.append(node("p","s-sub",intro));
 body.append(top);
 footer=node("div","s-card-ft");
 root.replaceChildren(body);
 title.focus({preventScroll:true});
}
function button(label,go,primary){
 const b=node("button","btn sm"+(primary?" dark":""),label);
 b.type="button";
 b.onclick=go;
 footer.append(b);
 if(!footer.parentNode)root.append(footer);
 return b;
}
function error(text){
 const el=node("div","x-feedback",text);
 el.setAttribute("role","alert");body.append(el);
}
function wait(text){
 const el=node("span","x-wait",text);
 el.setAttribute("role","status");body.append(el);
}
function path(done){
 const dl=node("dl","hm-path");
 function pair(label,value){
   const el=node("div");el.append(node("dt","",label),node("dd","",value));dl.append(el);
 }
 if(current&&!done)pair("Current home",current.appHost);
 pair(done?"Sharing home":"New home",selected.appHost);
 body.append(dl);
}
function clearMove(){
 try{sessionStorage.removeItem(storage);}catch{}
}
function pendingMove(){
 try{return sessionStorage.getItem(storage);}catch{return null;}
}
function leave(home){
 clearMove();
 location.assign(home?"https://"+home.appHost+"/settings/profile":"/");
}
function cancel(){button("Cancel",()=>leave(current));}
function signin(state){
 card(state==="finish"?"Sign in to finish the move":"Sign in to manage your sharing home","Use the Google account associated with your Open Artifacts email address.");
 if(state==="expired")error("Your sign-in expired. Sign in again to review your choices.");
 if(state==="failed")error("We couldn’t verify your account. Try signing in again.");
 cancel();
 button("Continue with Google",()=>{
   signinWait();
   location.assign("/auth/start?return=/sharing");
 },true);
}
function signinWait(){
 card("Sign in to manage your sharing home","Use the Google account associated with your Open Artifacts email address.");
 wait("Waiting for Google");cancel();
}
function conflict(){
 clearMove();
 card("Review your sharing home again","The confirmation may have expired or your home may have changed. Reload your choices before trying again.");
 cancel();button("Reload choices",load,true);
}
function option(id){return choices.options.find(x=>x.installId===id);}
function validHost(value){
 return typeof value==="string" && value.length<=253 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(value) && new URL("https://"+value).hostname===value;
}
async function load(){
 account=choices=current=selected=undefined;
 card("Sharing home");wait("Loading workspaces");cancel();
 try{
   const me=await fetch("/api/v1/me",{cache:"no-store",redirect:"error"});
   if(me.status===401)return signin("expired");
   if(!me.ok)throw Error();
   const verified=await me.json();
   if(verified?.principal!=="user"||!verified.email||!verified.csrf)return signin("failed");
   account=verified;
   body.prepend(node("div","hm-note",account.email));
   const result=await fetch("/sharing/home",{cache:"no-store",redirect:"error"});
   if(result.status===401)return signin("expired");
   if(!result.ok)throw Error();
   choices=await result.json();
   if(!choices.options.every(x=>validHost(x.appHost)&&/^i[a-z0-9]{11}$/.test(x.installId)))throw Error();
   current=option(choices.installId);
   if(choices.installId&&!current)return conflict();
   const raw=pendingMove();
   if(raw){
     let prior;try{prior=JSON.parse(raw);}catch{return conflict();}
     if(!prior)return conflict();
     selected=option(prior.to);
     if(!current||!selected||prior.email!==account.email||prior.from!==current.installId||
         prior.generation!==choices.generation||prior.host!==selected.appHost||prior.oldHost!==current.appHost)
       return conflict();
     return finish();
   }
   selected=current;
   choose();
 }catch{
   card("Sharing home","",true);error("Couldn’t load your workspaces. Try again.");
   cancel();button("Retry",load,true);
 }
}
function choose(){
 if(!choices.options.length){
   card("Sharing home","",true);
   body.append(node("p","s-sub","No eligible workspaces found. Check that you signed in with the right account."));
   cancel();button("Switch account",()=>signin(),true);return;
 }
 card("Choose your sharing home","New shares will appear in Shared with me in the workspace you choose.",true);
 const list=node("div","hm-list");
 list.setAttribute("role","radiogroup");list.setAttribute("aria-label","Sharing home");
 body.append(list);
 let next;
 for(const x of choices.options){
   const label=node("label","inst-option"), input=node("input");
   input.type="radio";input.name="home";input.checked=x===selected;
   input.onchange=()=>{selected=x;if(next)next.disabled=x===current;};
   label.append(input,node("b","",x.appHost));
   if(x===current)label.append(node("span","pill","Current"));
   list.append(label);
 }
 if(current&&choices.options.length===1){button("Done",()=>leave(current));return;}
 cancel();
 next=button(current?"Review move":"Save home",current?review:save,true);
 next.disabled=!selected||selected===current;
}
function review(){
 card("Move your sharing home?","Confirm this request on your current home. Then return here to save the change.",true);
 path(false);button("Back",choose);
 button("Open current home",()=>{
   const generation=choices.generation;
   try{sessionStorage.setItem(storage,JSON.stringify({generation,email:account.email,from:current.installId,oldHost:current.appHost,to:selected.installId,host:selected.appHost}));}catch{return conflict();}
   const fragment=new URLSearchParams({installId:selected.installId,appHost:selected.appHost,generation:String(generation)});
   location.assign("https://"+current.appHost+"/settings/profile#"+fragment);
 },true);
}
function finish(state){
 card("Save your sharing home","Check where new shares will arrive before saving.",true);
 path(false);
 if(state==="saving"){wait("Saving home");return;}
 if(state==="failed")error("Couldn’t save your home. Your choice is still here. Try again.");
 cancel();button(state==="failed"?"Retry":"Save home",save,true);
}
async function save(){
 finish("saving");
 try{
   const result=await fetch("/sharing/home",{method:"PUT",redirect:"error",
     headers:{"content-type":"application/json","x-csrf-token":account.csrf},
     body:JSON.stringify({installId:selected.installId,generation:choices.generation})});
   if(result.status===401)return signin("expired");
   if(result.status===409||result.status===403)return conflict();
   if(result.status!==204)throw Error();
   clearMove();
   card("Sharing home saved","New shares will arrive in Shared with me.");
   path(true);button("Done",()=>leave(selected),true);
 }catch{finish("failed");}
}
const query=new URLSearchParams(location.search);
if(query.has("error"))signin(query.get("error")==="expired"?"expired":"failed");
else if(query.has("signed"))load();
else if(location.hash==="#finish"){
 if(pendingMove())signin("finish");else conflict();
}else{
 clearMove();signin();
}
})();`;
