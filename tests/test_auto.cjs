const fs=require('fs'),vm=require('vm'),assert=require('node:assert/strict');
const root='/mnt/data/kufar_v216_work/';
const source={chrome:fs.readFileSync(root+'chrome/kufar-plus/cloud.js','utf8'),firefox:fs.readFileSync(root+'firefox/kufar-plus/cloud.js','utf8')};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
class Drive {
 constructor(){this.files=new Map();this.create=0;this.update=0;this.requests=0;this.failNext=false;}
 async fetch(raw,opts={}){
  this.requests++;
  const u=new URL(raw);const method=opts.method||'GET';
  if(this.failNext){this.failNext=false;throw new Error('Network failure for test');}
  if(u.hostname==='openidconnect.googleapis.com')return new Response(JSON.stringify({sub:'acct-001',email:'test@example.com',name:'Test'}));
  if(u.pathname==='/drive/v3/files/generateIds')return new Response(JSON.stringify({ids:['fid_'+(++this.create)]}));
  if(u.pathname==='/drive/v3/files' && method==='GET') return new Response(JSON.stringify({files:[...this.files.entries()].map(([id,x])=>({id,name:x.name,modifiedTime:'2026-11-04T09:00:00Z',version:'1'}))}));
  if(/^\/drive\/v3\/files\//.test(u.pathname)){
   const id=decodeURIComponent(u.pathname.split('/').pop());const x=this.files.get(id);
   if(!x) return new Response(JSON.stringify({error:{message:'not found'}}),{status:404});
   return new Response(JSON.stringify(x.payload));
  }
  if(u.pathname==='/upload/drive/v3/files' && method==='POST') {
   const txt=String(opts.body);const idMatch=txt.match(/"id":"(fid_[^"]+)"/);const nameMatch=txt.match(/"name":"([^"]+)"/);
   const payloadMatch=txt.match(/(\{"format":"kufar-plus-cloud-v1".*?\})(?=\r\n--kp)/s);
   assert(idMatch&&nameMatch&&payloadMatch, 'valid multipart');
   this.files.set(idMatch[1],{name:nameMatch[1],payload:JSON.parse(payloadMatch[1])});
   return new Response(JSON.stringify({id:idMatch[1]}));
  }
  if(u.pathname.startsWith('/upload/drive/v3/files/') && method==='PATCH'){
   const id=decodeURIComponent(u.pathname.split('/').pop());const file=this.files.get(id);
   assert(file);file.payload=JSON.parse(String(opts.body));this.update++;return new Response(JSON.stringify({id}));
  }
  throw new Error('Unexpected fetch '+method+' '+u.href);
 }
}
function browser(driver,drive,instance){
 const data={settings:{blockedSellers:[],enabled:true,siteTheme:'light'},kpCloudState:{connected:true,error:''}};
 if(driver==='firefox')data.kpGoogleToken={accessToken:'firefoxMock',expiresAt:Date.now()+3600000};
 const storeListeners=[],alarms=new Map(),alarmListeners=[],onMessage=[],onStart=[],onInstall=[];
 const storage={local:{
  get(keys,cb){let res={};for(const k of (Array.isArray(keys)?keys: typeof keys==='string'?[keys]:Object.keys(keys||{})))if(k in data)res[k]=structuredClone(data[k]);cb(res)},
  set(value,cb){const changes={};for(const [k,v] of Object.entries(value)){const oldValue=data[k];data[k]=structuredClone(v);if(JSON.stringify(v)!==JSON.stringify(oldValue))changes[k]={newValue:structuredClone(v),oldValue:structuredClone(oldValue)};}cb?.();if(Object.keys(changes).length)queueMicrotask(()=>storeListeners.forEach(f=>f(changes,'local')))},
  remove(keys,cb){const ks=Array.isArray(keys)?keys:[keys];for(const k of ks)delete data[k];cb?.()},
 },onChanged:{addListener(fn){storeListeners.push(fn)}}};
 const runtime={id:'ext',lastError:null,getManifest:()=>({browser_specific_settings:driver==='firefox'?{gecko:{id:'x'}}:undefined,oauth2:{client_id:'client'}}),getURL:()=> 'chrome-extension://ext/',onMessage:{addListener(fn){onMessage.push(fn)}},onStartup:{addListener(fn){onStart.push(fn)}},onInstalled:{addListener(fn){onInstall.push(fn)}}};
 const chrome={storage,runtime,identity:{getAuthToken(p,cb){cb('google-token')}},alarms:{create(n,p){alarms.set(n,p)},clear(n,cb){const yes=alarms.delete(n);cb?.(yes)},onAlarm:{addListener(fn){alarmListeners.push(fn)}}}};
 const acceleratedTimeout=(fn,delay,...args)=>setTimeout(fn, delay===4000?60:delay,...args);
 const context=vm.createContext({chrome,crypto:global.crypto||require('node:crypto').webcrypto,fetch:(u,o)=>drive.fetch(u,o),URL,URLSearchParams,AbortController,TextEncoder,Response,Uint8Array,btoa,atob,Date,setTimeout:acceleratedTimeout,clearTimeout,console,globalThis:null});context.globalThis=context;
 vm.runInContext(source[driver],context,{filename:driver+'.js'});
 function update(sellers){return new Promise(resolve=>storage.local.set({settings:{...data.settings,blockedSellers:sellers}},resolve))}
 function send(type){return new Promise(resolve=>{const sender={id:'ext',url:'chrome-extension://ext/popup/popup.html'};for(const fn of onMessage){const consumed=fn({type},sender,resolve);if(consumed)break;}})}
 return {data,update,send,onStart:()=>onStart.forEach(fn=>fn()),alarm:n=>alarmListeners.forEach(fn=>fn({name:n})),alarms,instance};
}
function seller(id,name='Name',note='') {return {id,name,profileUrl:'https://www.kufar.by/user/'+id,note,nameSource:'manual'}}
(async()=>{
 const drive=new Drive();const c=browser('chrome',drive,'chrome-one');
 await c.update([seller('alice')]);await sleep(300);
 assert.equal(drive.files.size,1,'one cloud file created');assert.equal(c.data.kpCloudState.pending,false);assert.equal(c.data.kpCloudState.error,'');
 const requests1=drive.requests;
 await c.update([seller('alice'),seller('bob')]);await sleep(5);await c.update([seller('alice'),seller('bob'),seller('charlie')]);
 await sleep(300);assert.equal(drive.update,1,'debounced two changes into one PATCH');
 assert.equal(c.data.kpCloudState.pending,false);
 // Simulate offline failure, then manual backup alarm
 drive.failNext=true;
 await c.update([seller('alice'),seller('charlie')]);await sleep(220);
 assert.equal(c.data.kpCloudState.pending,true,'failed upload remains pending');
 c.alarm('kpCloudChanged');await sleep(200);
 assert.equal(c.data.kpCloudState.pending,false,'retry uploaded');
 const f=browser('firefox',drive,'firefox-two');f.onStart();await sleep(250);
 assert.equal(f.data.settings.blockedSellers.length,2,'Firefox pulls list on startup');
 await f.update([seller('alice'),seller('charlie'),seller('david')]);await sleep(250);
 c.alarm('kpCloudSync');await sleep(250);
 assert.equal(c.data.settings.blockedSellers.length,3,'Chrome receives remote addition');
 assert.equal(f.data.kpCloudState.error,'');
 console.log('PASS: auto-sync after change, burst debounce, failure retry, startup pull, 2-browser convergence.');
 console.log(JSON.stringify({files:drive.files.size,requests:drive.requests,updates:drive.update,chromeCount:c.data.settings.blockedSellers.length,firefoxCount:f.data.settings.blockedSellers.length}));
})().catch(e=>{console.error(e);process.exit(1)});
