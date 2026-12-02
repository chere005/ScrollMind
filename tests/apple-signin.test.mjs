// Apple ID sign-in in the system browser (src/main/apple-signin.cjs, the bridge's token store and the page's half): a fake browser
// (a stubbed openExternal that POSTs to the loopback address the way the site's page does) and a fake CloudKit. Nothing
// reaches Apple or the site. The protocol tests are NoteMind's (test/apple-signin.test.cjs) too: the module is the same file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isSchemaError } from '../src/core/icloud-sync.mjs';
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {createAppleSignin,listen,signinURL,siteFrom,pageOn,newState,validState,validToken,SITES,LIMIT_MS}=require('../src/main/apple-signin.cjs');
const {cookieTokenStore}=require('../src/main/icloud-web-bridge.cjs');
const {CLOUD}=require('../src/main/icloud-web.cjs');

/** POST a form to the loopback address; resolves to {status, body}, or rejects when nothing listens. */
function post(url,fields,{type='application/x-www-form-urlencoded',method='POST'}={}){
 const body=new URLSearchParams(fields).toString();
 return new Promise((resolve,reject)=>{
  const req=http.request(url,{method,headers:{'content-type':type,'content-length':Buffer.byteLength(body)}},res=>{let text='';res.setEncoding('utf8');res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,body:text,headers:res.headers}));});
  req.on('error',reject);req.end(method==='GET'?undefined:body);
 });
}
const returnOf=url=>new URL(url).searchParams.get('return');
const stateOf=url=>new URL(url).searchParams.get('state');

test('the sign-in address names the app, a loopback return on the listener\'s port and a fresh 256-bit state; only MindSuite sites',()=>{
 const state=newState();
 assert.ok(validState(state)&&state.length===43);
 assert.notEqual(newState(),state);
 const url=new URL(signinURL({app:'scrollmind',port:49152,state}));
 assert.equal(url.origin+url.pathname,'https://seancheren.com/account/apple/');
 assert.deepEqual([...url.searchParams.keys()],['app','return','state']);
 assert.equal(url.searchParams.get('return'),'http://127.0.0.1:49152/apple');
 assert.equal(new URL(signinURL({site:'https://test.seancheren.com',app:'scrollmind',port:1024,state})).host,'test.seancheren.com');
 assert.throws(()=>signinURL({site:'https://evil.example',app:'notemind',port:49152,state}));
 assert.throws(()=>signinURL({app:'calmind',port:49152,state}));
 assert.throws(()=>signinURL({app:'notemind',port:80,state}));
 assert.throws(()=>signinURL({app:'notemind',port:49152,state:'short'}));
 assert.equal(siteFrom('https://test.seancheren.com'),'https://test.seancheren.com');
 assert.equal(siteFrom('https://evil.example'),SITES[0]);
 assert.equal(siteFrom(undefined),SITES[0]);
 assert.equal(siteFrom('https://dev.seancheren.com'),SITES[0],'dev is not offered: the CloudKit web token does not allow it');
 assert.throws(()=>signinURL({site:'https://dev.seancheren.com',app:'scrollmind',port:1024,state:newState()}),/Not a MindSuite site/);
 assert.equal(pageOn('https://test.seancheren.com','https://seancheren.com/ScrollMind/icloud/'),'https://test.seancheren.com/ScrollMind/icloud/');
 assert.equal(pageOn(SITES[0],'https://seancheren.com/ScrollMind/icloud/'),'https://seancheren.com/ScrollMind/icloud/');
 assert.throws(()=>pageOn('https://dev.seancheren.com','https://seancheren.com/ScrollMind/icloud/'),/Not a MindSuite site/);
 assert.equal(LIMIT_MS,600000,'the suite\'s loopback limit');
 assert.ok(validToken('a+b/c=_-.:'));
 for(const bad of ['',' x','a b','x'.repeat(8193),'é',null])assert.ok(!validToken(bad),String(bad));
});

test('the listener binds 127.0.0.1 only, answers a wrong state with 400 and keeps waiting, then hands over the token once and closes',async()=>{
 const state=newState(),pending=await listen(state,{appName:'ScrollMind <&>',limitMs:10000});
 const url='http://127.0.0.1:'+pending.port+'/apple';
 await assert.rejects(post('http://[::1]:'+pending.port+'/apple',{state,token:'t'}),'not on IPv6 loopback');
 const wrong=await post(url,{state:newState(),token:'stolen'});
 assert.equal(wrong.status,400);
 assert.ok(!wrong.body.includes('stolen'));
 assert.equal((await post('http://127.0.0.1:'+pending.port+'/signin',{state,token:'t'})).status,404,'another path');
 assert.equal((await post(url,{state,token:'t'},{method:'GET'})).status,404,'a GET');
 assert.equal((await post(url,{state,token:'t'},{type:'text/plain'})).status,400,'not a form');
 const right=await post(url,{state,token:'ck-token-1'});
 assert.equal(right.status,200);
 assert.match(right.body,/ScrollMind &lt;&amp;&gt; has your Apple ID sign-in\. You can close this tab/);
 assert.ok(!right.body.includes('ck-token-1')&&!right.body.includes(state),'nothing reflected');
 assert.equal(right.headers['cache-control'],'no-store');
 assert.equal(await pending.result,'ck-token-1');
 await new Promise(done=>setTimeout(done,50));
 await assert.rejects(post(url,{state,token:'second'}),'a second hit finds nothing listening');
});

test('the page\'s cancel ends the wait as cancelled; a matching POST without a token fails it; the app\'s cancel resolves null',async()=>{
 let state=newState(),pending=await listen(state,{appName:'ScrollMind'});
 const cancelled=await post('http://127.0.0.1:'+pending.port+'/apple',{state,error:'cancelled'});
 assert.equal(cancelled.status,200);assert.match(cancelled.body,/Sign-in cancelled/);
 await assert.rejects(pending.result,{code:'cancelled'});
 state=newState();pending=await listen(state);
 await post('http://127.0.0.1:'+pending.port+'/apple',{state,token:'has space'});
 await assert.rejects(pending.result,{code:'failed'});
 state=newState();pending=await listen(state);
 pending.cancel();
 assert.equal(await pending.result,null);
 await assert.rejects(post('http://127.0.0.1:'+pending.port+'/apple',{state,token:'late'}),'closed on cancel');
});

test('the wait is bounded: past the limit it rejects with timeout and stops listening',async()=>{
 const state=newState(),pending=await listen(state,{limitMs:80});
 await assert.rejects(pending.result,{code:'timeout'});
 await assert.rejects(post('http://127.0.0.1:'+pending.port+'/apple',{state,token:'late'}));
});

test('an oversized body is cut off and the wait goes on',async()=>{
 const state=newState(),pending=await listen(state,{limitMs:5000});
 await post('http://127.0.0.1:'+pending.port+'/apple',{state,token:'x'.repeat(20000)}).catch(()=>{});
 const ok=await post('http://127.0.0.1:'+pending.port+'/apple',{state,token:'small'});
 assert.equal(ok.status,200);
 assert.equal(await pending.result,'small');
});

test('signIn opens the site\'s page in the browser (a fake browser posts back), a new sign-in cancels the one before, and a browser that will not open fails cleanly',async()=>{
 const opened=[];
 const signin=createAppleSignin({app:'scrollmind',appName:'ScrollMind',openExternal:async url=>{opened.push(url);}});
 const first=signin.signIn();
 while(opened.length<1)await new Promise(done=>setTimeout(done,5));
 assert.ok(signin.pending());
 const second=signin.signIn();
 assert.equal(await first,null,'the first one is cancelled');
 while(opened.length<2)await new Promise(done=>setTimeout(done,5));
 assert.notEqual(stateOf(opened[0]),stateOf(opened[1]));
 await assert.rejects(post(returnOf(opened[0]),{state:stateOf(opened[0]),token:'old'}),'the first listener is gone');
 const reply=await post(returnOf(opened[1]),{state:stateOf(opened[1]),token:'ck-token-2'});
 assert.equal(reply.status,200);
 assert.equal(await second,'ck-token-2');
 assert.ok(!signin.pending());
 const broken=createAppleSignin({app:'scrollmind',appName:'ScrollMind',openExternal:async()=>{throw Error('no browser');}});
 await assert.rejects(broken.signIn(),{code:'browser'});
 assert.throws(()=>createAppleSignin({app:'calmind',openExternal:()=>{}}));
});

test('the token is kept in the cookie CloudKit JS\'s own persisted sign-in used, so a sign-in made before still works; signing out removes it',async()=>{
 const jar=new Map();
 const cookies={
  async get({url,name}){const c=jar.get(name);return c&&new URL(url).pathname.startsWith(c.path)?[c]:[];},
  async set(c){jar.set(c.name,{...c,path:c.path});},
  async remove(url,name){jar.delete(name);},
  async flushStore(){},
 };
 jar.set(CLOUD.container,{name:CLOUD.container,value:'legacy-token',path:'/ScrollMind/icloud'});   // what CloudKit JS wrote before
 const store=cookieTokenStore(cookies,CLOUD,{now:()=>1_000_000_000_000});
 assert.equal(await store.get(),'legacy-token','an existing sign-in is read as it is');
 await store.set('new-token');
 const kept=jar.get(CLOUD.container);
 assert.equal(kept.value,'new-token');
 assert.equal(kept.path,'/ScrollMind/icloud');
 assert.equal(kept.url,CLOUD.page);
 assert.equal(kept.httpOnly,true);assert.equal(kept.secure,true);
 assert.equal(kept.expirationDate,1_000_000_000+14*86400);
 await store.set(null);
 assert.equal(await store.get(),null);
 jar.set(CLOUD.container,{name:CLOUD.container,value:'null',path:'/ScrollMind/icloud'});
 assert.equal(await store.get(),null,'CloudKit\'s signed-out marker is no token');
});

/** The page (src/icloud-web-page.js) with a fake bridge, a fake CloudKit and a minimal document. */
function pageWorld({stored=null,db={}}={}){
 const sent={state:[],put:[],results:[],signIn:0,cancel:0},handlers={};
 const els={};
 const el=id=>(els[id]??={id,hidden:false,textContent:'',listeners:{},addEventListener(type,fn){this.listeners[type]=fn;},click(){this.listeners.click?.();},replaceChildren(){}});
 for(const id of ['scrollmind-web-status','scrollmind-web-error','scrollmind-web-sign-in','scrollmind-web-cancel','scrollmind-web-sign-out','scrollmind-web-reader','scrollmind-web-sync','scrollmind-web-conflicts'])el(id);
 els['scrollmind-web-config']={textContent:JSON.stringify({container:'iCloud.example',environment:'development',apiToken:'api'})};
 const bridge={state:v=>sent.state.push(v),result:v=>sent.results.push(v),upload(){},openReader(){},syncNow(){},token:async()=>stored,putToken:v=>sent.put.push(v),signIn:()=>sent.signIn++,cancelSignIn:()=>sent.cancel++,
  onToken:fn=>handlers.token=fn,onSignin:fn=>handlers.signin=fn,onJob:fn=>handlers.job=fn,onSummary:fn=>handlers.summary=fn};
 let configured=null,signsIn,signsOut;const calls={signsIn:0,signsOut:0};
 const CloudKit={
  configure(c){configured=c;},
  getDefaultContainer(){
   const store=configured.services.authTokenStore;
   const who=()=>store.getToken('iCloud.example')?{userRecordName:'_user-'+store.getToken('iCloud.example')}:null;
   const container={
    privateCloudDatabase:db,
    // As in CloudKit JS: setUpAuth() answers who is signed in; whenUserSignsIn() belongs to its own popup sign-in, so a
    // token put in the store does not resolve it (the page must use setUpAuth()'s answer).
    setUpAuth:async()=>who(),
    whenUserSignsIn:()=>{calls.signsIn++;return new Promise(done=>{signsIn=done;});},
    whenUserSignsOut:()=>{calls.signsOut++;return new Promise(done=>{signsOut=done;});},
    signOut(){store.putToken('iCloud.example',null);const f=signsOut;signsOut=null;f?.();},
   };
   return container;
  },
 };
 const ctx={document:{getElementById:id=>els[id]||null},scrollmindWeb:bridge,CloudKit,matchMedia:()=>({matches:false}),JSON,Error,Promise,Object,String,Date,Math,Number,WeakMap};
 vm.createContext(ctx);
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','src','main','icloud-web-page.js'),'utf8'),ctx);
 return {els,sent,handlers,calls,configured:()=>configured,notice:user=>{const f=signsIn;signsIn=null;f?.(user);}};
}
const tick=async()=>{for(let i=0;i<5;i++)await new Promise(done=>setImmediate(done));};

test('the page signs CloudKit JS in with the kept token, through a token store of its own; Apple\'s buttons go into the hidden holder',async()=>{
 const w=pageWorld({stored:'kept-token'});
 await tick();
 const c=w.configured();
 assert.equal(c.services.authTokenStore.getToken('iCloud.example'),'kept-token');
 assert.equal(c.containers[0].apiTokenAuth.persist,true);
 assert.equal(c.containers[0].apiTokenAuth.signInButton.id,'scrollmind-web-apple-in');
 assert.equal(c.containers[0].apiTokenAuth.signOutButton.id,'scrollmind-web-apple-out');
 assert.deepEqual({...w.sent.state.at(-1)},{signedIn:true,appleId:'_user-kept-token',error:null});
 assert.equal(w.els['scrollmind-web-sign-in'].hidden,true);
 assert.equal(w.els['scrollmind-web-sign-out'].hidden,false);
 c.services.authTokenStore.putToken('iCloud.example','rotated');
 assert.equal(c.services.authTokenStore.getToken('iCloud.example'),'rotated');
 assert.deepEqual(w.sent.put,['rotated'],'a token CloudKit rotates is kept');
 w.els['scrollmind-web-sign-out'].click();
 await tick();
 assert.equal(w.sent.put.at(-1),null,'signing out clears the kept token');
 assert.equal(w.sent.state.at(-1).signedIn,false);
});

test('signed out, Sign in with Apple ID asks ScrollMind to open the browser; the token that comes back signs the page in',async()=>{
 const w=pageWorld();
 await tick();
 assert.equal(w.sent.state.at(-1).signedIn,false);
 assert.equal(w.els['scrollmind-web-sign-in'].hidden,false);
 w.els['scrollmind-web-sign-in'].click();
 assert.equal(w.sent.signIn,1);
 assert.equal(w.els['scrollmind-web-cancel'].hidden,false,'a cancel while the browser is open');
 assert.match(w.els['scrollmind-web-status'].textContent,/in your browser/);
 w.els['scrollmind-web-cancel'].click();assert.equal(w.sent.cancel,1);
 w.handlers.signin({state:'timeout'});
 assert.match(w.els['scrollmind-web-status'].textContent,/took too long/);
 w.handlers.token('browser-token');
 await tick();
 assert.equal(w.configured().services.authTokenStore.getToken('iCloud.example'),'browser-token');
 assert.deepEqual({...w.sent.state.at(-1)},{signedIn:true,appleId:'_user-browser-token',error:null});
 assert.equal(w.els['scrollmind-web-sign-in'].hidden,true);
 assert.equal(w.calls.signsOut,1,'the sign-out is watched once');
 w.notice({userRecordName:'_user-browser-token'});
 await tick();
 assert.equal(w.calls.signsOut,1,'CloudKit\'s own sign-in notice does not watch the sign-out twice');
 w.els['scrollmind-web-sign-out'].click();
 await tick();
 assert.equal(w.sent.state.at(-1).signedIn,false);
 w.handlers.token('second-token');
 await tick();
 assert.deepEqual({...w.sent.state.at(-1)},{signedIn:true,appleId:'_user-second-token',error:null},'signing in again after a sign-out works too');
 assert.equal(w.calls.signsOut,2);
});

/** The bridge (src/icloud-web-bridge.cjs) with a fake Electron: its windows record what they are sent. */
function fakeElectron(){
 const {EventEmitter}=require('node:events');
 const ipcMain=new EventEmitter(),handlers=new Map(),windows=[],opened=[];
 ipcMain.handle=(name,fn)=>handlers.set(name,fn);ipcMain.removeHandler=name=>handlers.delete(name);
 class BrowserWindow extends EventEmitter{
  constructor(options){super();this.options=options;this.visible=false;this.destroyed=false;this.sent=[];const self=this;
   this.webContents=Object.assign(new EventEmitter(),{send:(...args)=>self.sent.push(args),setWindowOpenHandler(fn){self.openHandler=fn;}});windows.push(this);}
  setMenuBarVisibility(){} loadURL(url,options){this.loaded=options;return Promise.resolve();} isDestroyed(){return this.destroyed;} isVisible(){return this.visible;}
  show(){this.visible=true;} hide(){this.visible=false;} focus(){} destroy(){this.destroyed=true;this.emit('closed');}
 }
 return {electron:{app:new EventEmitter(),BrowserWindow,ipcMain,shell:{openExternal:async url=>{opened.push(url);}},session:{fromPartition:()=>({cookies:null})}},handlers,windows,opened,ipcMain};
}
function loadBridge(fake){
 const Module=require('node:module'),file=require.resolve('../src/main/icloud-web-bridge.cjs'),original=Module._load;
 delete require.cache[file];
 Module._load=function(request,...rest){return request==='electron'?fake.electron:original.call(this,request,...rest);};
 try{return require(file);}finally{Module._load=original;delete require.cache[file];}
}

test('the bridge: Sign in with Apple ID keeps the browser\'s token and hands it to the page; the window opens no Apple page; the page reads the kept token',async()=>{
 const fake=fakeElectron(),{createWebBridge}=loadBridge(fake);
 const kept=[];let stored='kept-before';
 const tokenStore={get:async()=>stored,set:async value=>{kept.push(value);stored=value;}};
 let answer='browser-token';
 const signin={signIn:async()=>{if(answer instanceof Error)throw answer;return answer;},cancel(){},pending:()=>false};
 const bridge=createWebBridge({config:CLOUD,tokenStore,signin,openExternal:async url=>fake.opened.push(url)});
 bridge.show();
 const win=fake.windows[0],from={sender:win.webContents};
 assert.equal(win.loaded.baseURLForDataURL,CLOUD.page,'the page runs on the production origin that signs in');
 assert.equal(await fake.handlers.get('icloud-web:token')(from),'kept-before','the page reads the kept token');
 assert.equal(await fake.handlers.get('icloud-web:token')({sender:{}}),null,'no other page does');
 assert.deepEqual(win.openHandler({url:'https://appleid.apple.com/auth'}),{action:'deny'});
 assert.deepEqual(win.openHandler({url:'https://idmsa.apple.com/IDMSWebAuth/signin'}),{action:'deny'});
 assert.deepEqual(fake.opened,[],'Apple\'s sign-in is neither shown nor sent to the browser from here');
 win.openHandler({url:'https://seancheren.com/MindSuite/'});
 await new Promise(done=>setImmediate(done));
 assert.deepEqual(fake.opened,['https://seancheren.com/MindSuite/']);
 fake.ipcMain.emit('icloud-web:sign-in',from);
 await new Promise(done=>setTimeout(done,10));
 assert.deepEqual(kept,['browser-token']);
 assert.deepEqual(win.sent.filter(([name])=>name==='icloud-web:token'),[['icloud-web:token','browser-token']]);
 assert.deepEqual(win.sent.filter(([name])=>name==='icloud-web:signin').map(([,v])=>v.state),['idle','waiting','idle']);
 fake.ipcMain.emit('icloud-web:put-token',from,'rotated');
 fake.ipcMain.emit('icloud-web:put-token',{sender:{}},'forged');
 fake.ipcMain.emit('icloud-web:put-token',from,null);
 await new Promise(done=>setImmediate(done));
 assert.deepEqual(kept,['browser-token','rotated',null],'the page\'s token changes are kept; another sender\'s are not');
 answer=Object.assign(Error('t'),{code:'timeout'});
 assert.equal(await bridge.signIn(),false);
 assert.equal(win.sent.at(-1)[1].state,'timeout');
 bridge.dispose();
 assert.ok(!fake.handlers.has('icloud-web:token'));
 assert.equal(fake.ipcMain.listenerCount('icloud-web:sign-in'),0);
});

test('the bridge: with MINDSUITE_SITE naming the test instance, the page runs on the test origin that minted the token; dev falls back to production',async()=>{
 const before=process.env.MINDSUITE_SITE;
 try{
  for(const [site,page] of [['https://test.seancheren.com','https://test.seancheren.com/ScrollMind/icloud/'],['https://dev.seancheren.com',CLOUD.page]]){
   process.env.MINDSUITE_SITE=site;
   const fake=fakeElectron(),{createWebBridge}=loadBridge(fake);
   const opened=[];
   const bridge=createWebBridge({config:CLOUD,tokenStore:{get:async()=>null,set:async()=>{}},openExternal:async url=>{opened.push(url);}});
   bridge.show();
   assert.equal(fake.windows[0].loaded.baseURLForDataURL,page);
   bridge.dispose();
  }
 }finally{if(before===undefined)delete process.env.MINDSUITE_SITE;else process.env.MINDSUITE_SITE=before;}
});

test('the page passes a missing record type on with CloudKit\'s code, and the sync knows it for a missing schema, not a missing record',async()=>{
 const db={newRecordsBatch:()=>{const ops=[];return {create:r=>ops.push(r),replace:r=>ops.push(r),update:r=>ops.push(r),forceReplace:r=>ops.push(r),async commit(){
  const record=ops[0];
  if(record.recordType==='ScrollMindFile')return {hasErrors:true,errors:[{ckErrorCode:'NOT_FOUND',reason:"could not find record_type with name 'ScrollMindFile'"}]};
  return {hasErrors:true,errors:[{ckErrorCode:'NOT_FOUND',reason:'record not found'}]};}};}};
 const w=pageWorld({stored:'kept-token',db});
 await tick();
 const run=async job=>{w.handlers.job(job);await tick();return w.sent.results.find(r=>r.id===job.id);};
 const missing=await run({id:1,op:'save',mode:'create',record:{recordType:'ScrollMindFile',recordName:'smf-a',fields:{name:'A'}},appleId:'_user-kept-token'});
 assert.deepEqual([missing.ok,missing.code,missing.error],[false,'NOT_FOUND',"NOT_FOUND: could not find record_type with name 'ScrollMindFile'"]);
 assert.ok(isSchemaError(Object.assign(Error(missing.error),{code:missing.code})));
 const gone=await run({id:2,op:'save',mode:'replace',tag:'t1',record:{recordType:'ScrollMindSync',recordName:'scrollmind-sync',fields:{}},appleId:'_user-kept-token'});
 assert.deepEqual([gone.ok,gone.code],[false,'NOT_FOUND']);
 assert.ok(!isSchemaError(Object.assign(Error(gone.error),{code:gone.code})),'a record that is not there is not a schema problem');
});
