// The window behind File > Sync with iCloud. It shows the sign-in state, and while hidden it carries iCloud sync's reads and writes
// (src/core/icloud-sync.mjs, through cloudFromBridge below) to CloudKit. Its page (src/main/icloud-web.html + src/main/icloud-web-page.js) is ScrollMind's own, loaded as a
// data: page whose origin is the seancheren.com address the CloudKit web token allows, in a session of its own.
// Sign in with Apple ID happens in the system browser (src/main/apple-signin.cjs, the site's /account/apple/): this window never
// shows Apple's sign-in and opens no child window. The token the browser hands back is kept where CloudKit JS used to keep its
// persisted session, the cookie named after the container in this window's own session (cookieTokenStore), so a sign-in made
// before still works; the page reads it through its preload and gives it to CloudKit JS as its token store.
// Links open in the browser. A hidden window that has nothing to do closes after a few minutes and comes back when needed.
'use strict';
const {app,BrowserWindow,ipcMain,shell,session}=require('electron'),fs=require('node:fs'),path=require('node:path');
const {createAppleSignin,siteFrom,pageOn}=require('./apple-signin.cjs');

const SAVE_TIMEOUT_MS=15*60*1000,REMOVE_TIMEOUT_MS=5*60*1000,START_TIMEOUT_MS=30000,IDLE_MS=3*60*1000;
const webURL=value=>{try{const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password?url:null;}catch{return null;}};
/** Apple's hosts: this window never opens them (Apple's sign-in happens in the browser). */
const isApple=url=>{const host=url.hostname;return host==='apple.com'||host.endsWith('.apple.com')||host==='icloud.com'||host.endsWith('.icloud.com')||host.endsWith('.apple-cloudkit.com');};

/** CloudKit JS kept a persisted session for 14 days after its last use; the token here lasts as long. */
const TOKEN_DAYS=14;
/**
 * The token store: the cookie CloudKit JS's own persisted sign-in used (named after the container, on the page's path), in the
 * window's session. `cookies` is an Electron session's cookies (or a fake with get/set/remove).
 */
function cookieTokenStore(cookies,config,{now=Date.now}={}){
 const page=new URL(config.page),name=config.container,pathName=page.pathname.replace(/\/$/,'')||'/';
 return {
  async get(){
   const found=(await cookies.get({url:page.href,name})).find(cookie=>cookie.name===name);
   const value=found?.value;
   return typeof value==='string'&&value&&value!=='null'?value:null;
  },
  async set(token){
   if(typeof token!=='string'||!token||token==='null'){await cookies.remove(page.href,name);}
   else await cookies.set({url:page.href,name,value:token,path:pathName,secure:true,httpOnly:true,sameSite:'strict',expirationDate:Math.floor(now()/1000)+TOKEN_DAYS*86400});
   await cookies.flushStore?.();
  },
 };
}

/** Post the original bytes to Apple's short-lived asset URL without browser credentials. */
async function uploadAsset(address,bytes,{send=fetch,signal}={}){
 const url=webURL(address),host=url?.hostname||'';
 if(!url||url.port||!(/\.(icloud-content|apple-cloudkit)\.com$/.test(host)||/^[a-z0-9-]+-content\.icloud\.com$/.test(host))){
  throw Error('CloudKit returned an unexpected file upload host'+(host?' ('+host+')':'')+'.');
 }
 const response=await send(url.href,{method:'POST',body:bytes,headers:{'content-type':'application/octet-stream'},redirect:'error',signal});
 if(!response.ok){await response.body?.cancel();throw Error('The iCloud file upload returned HTTP '+response.status+'.');}
 const asset=(await response.json())?.singleFile;
 if(typeof asset?.receipt!=='string'||!asset.receipt)throw Error('iCloud did not return a file upload receipt.');
 return {singleFile:asset};
}

/** Fetch one asset from Apple's short-lived download URL, only from Apple's content hosts, without browser credentials. */
async function downloadAsset(address,{send=fetch,signal}={}){
 const url=webURL(address),host=url?.hostname||'';
 if(!url||url.port||!/\.icloud-content\.com$/.test(host))throw Error('CloudKit returned an unexpected download host'+(host?' ('+host+')':'')+'.');
 const response=await send(url.href,{method:'GET',redirect:'error',cache:'no-store',credentials:'omit',signal});
 if(!response.ok){await response.body?.cancel?.();throw Error('The iCloud download returned HTTP '+response.status+'.');}
 return new Uint8Array(await response.arrayBuffer());
}

/**
 * iCloud sync's view of CloudKit (createSync's `cloud`), carried by the bridge's page. Each call names the Apple ID its pass began
 * with; while another is signed in it is refused here, and again by the page, so nothing of one Apple ID goes into another's.
 */
function cloudFromBridge(bridge,{send=fetch,limit=240*1024*1024}={}){
 const signedAs=async options=>{
  const id=await bridge.appleId();
  if(!id)throw Object.assign(Error('Not signed in to iCloud.'),{code:'AUTH'});
  if(options?.appleId!==undefined&&options.appleId!==id)throw Object.assign(Error('The Apple ID changed. Sign in again to continue.'),{code:'AUTH'});
  return id;
 };
 return {
  appleId:()=>bridge.appleId(),
  async fetch(names,keys,options){
   const id=await signedAs(options);
   const reply=await bridge.call('fetch',{names,keys,appleId:id});
   const out=new Map();
   for(const record of reply?.records||[])if(record&&typeof record.name==='string')out.set(record.name,record);
   return out;
  },
  async download(urls,size){
   const chunks=[];let total=0;
   for(const url of urls){const chunk=await downloadAsset(url,{send});total+=chunk.length;if(total>Math.min(limit,size))throw Error('iCloud sent more than the document holds.');chunks.push(chunk);}
   return new Uint8Array(Buffer.concat(chunks));
  },
  async save(record,{mode='create',tag=null,...options}={}){
   const id=await signedAs(options);
   const reply=await bridge.call('save',{record,mode,tag,appleId:id},record);
   return reply?.tag??null;
  },
  async remove(names,options){const id=await signedAs(options);await bridge.remove(names,id);},
 };
}

/** The page, with the container settings in it. */
function pageHTML(config){
 const settings=JSON.stringify({container:config.container,environment:config.environment,apiToken:config.apiToken}).replace(/</g,'\\u003c');
 const script=fs.readFileSync(path.join(__dirname,'icloud-web-page.js'),'utf8').replace(/<\/script/gi,'<\\/script');
 return fs.readFileSync(path.join(__dirname,'icloud-web.html'),'utf8').replace('/*CONFIG*/',()=>settings).replace('/*PAGE*/',()=>script);
}

function createWebBridge({config,icon,partition='persist:scrollmind-icloud-web',summary=()=>null,onState=()=>{},openReader=()=>{},syncNow=()=>{},log=()=>{},idleMs=IDLE_MS,
 tokenStore=null,signin=null,openExternal=url=>shell.openExternal(url)}){
 let win=null,started=null,state=null,quitting=false,disposed=false,idle=null,seq=0,signinState='idle';
 // The site signs in and the page runs on the same origin: a token minted on the test instance is used from the test instance.
 const site=siteFrom(process.env.MINDSUITE_SITE||config.site),pageURL=pageOn(site,config.page);
 const tokens=()=>tokenStore||(tokenStore=cookieTokenStore(session.fromPartition(partition).cookies,{...config,page:pageURL}));
 const apple=()=>signin||(signin=createAppleSignin({app:'scrollmind',appName:'ScrollMind',site,openExternal}));
 const jobs=new Map();
 const own=event=>!!win&&!win.isDestroyed()&&event.sender===win.webContents;

 const onStateMessage=(event,value)=>{
  if(!own(event))return;
  const before=state;
  state={signedIn:value?.signedIn===true,appleId:typeof value?.appleId==='string'?value.appleId:null,error:typeof value?.error==='string'?value.error:null};
  if(before?.signedIn&&before.appleId!==state.appleId)failJobs('The Apple ID changed.');
  started?.resolve();
  if(state.error)log('iCloud sync: '+state.error);
  try{onState(state,before);}catch{}
  sendSummary();
 };
 const onResult=(event,value)=>{
  if(!own(event))return;
  const job=jobs.get(value?.id);if(!job)return;
  jobs.delete(value.id);clearTimeout(job.timer);job.abort.abort();
  if(value.ok)job.resolve(value.data);
  else job.reject(Object.assign(Error(typeof value.error==='string'?value.error:'iCloud did not take it.'),{code:typeof value.code==='string'?value.code:'',conflict:/CONFLICT|EXISTS|OP_LOCK/.test(String(value.code||''))}));
 };
 const onUploadAsset=async(event,{id,field,index,url}={})=>{
  const job=own(event)&&jobs.get(id),record=job?.record;
  const items=typeof field==='string'&&Object.hasOwn(record?.assets||{},field)?record.assets[field].items:null;
  const raw=Number.isSafeInteger(index)&&index>=0?items?.[index]?.bytes:null;
  const bytes=raw instanceof Uint8Array?Buffer.from(raw.buffer,raw.byteOffset,raw.byteLength):null;
  if(!state?.signedIn||state.appleId!==job?.appleId||!bytes)throw Error('This file upload has ended.');
  try{return await uploadAsset(url,bytes,{signal:job.abort.signal});}
  catch(error){if(!job.abort.signal.aborted)log('iCloud sync: '+error.message);throw error;}
 };
 const onOpenReader=event=>{if(own(event))openReader();};
 const onToken=event=>own(event)?tokens().get().catch(()=>null):null;
 const onPutToken=(event,value)=>{if(own(event))void tokens().set(typeof value==='string'?value:null).catch(error=>log('iCloud sync: the sign-in could not be kept ('+error.message+').'));};
 const onSignIn=event=>{if(own(event))void signIn();};
 const onCancelSignIn=event=>{if(own(event)){apple().cancel();}};
 ipcMain.handle('icloud-web:token',onToken);
 ipcMain.on('icloud-web:put-token',onPutToken);
 ipcMain.on('icloud-web:sign-in',onSignIn);
 ipcMain.on('icloud-web:cancel-sign-in',onCancelSignIn);
 ipcMain.on('icloud-web:state',onStateMessage);
 ipcMain.on('icloud-web:result',onResult);
 ipcMain.on('icloud-web:open-reader',onOpenReader);
 const onSyncNow=event=>{if(own(event))syncNow();};
 ipcMain.on('icloud-web:sync-now',onSyncNow);
 ipcMain.handle('icloud-web:upload',onUploadAsset);
 const beforeQuit=()=>{quitting=true;};
 app.on('before-quit',beforeQuit);

 function sendSignin(){if(win&&!win.isDestroyed()){try{win.webContents.send('icloud-web:signin',{state:signinState});}catch{}}}
 /** Sign in with Apple ID in the browser; the token goes to the store and to the page, which signs CloudKit JS in with it. */
 async function signIn(){
  signinState='waiting';sendSignin();
  try{
   const token=await apple().signIn();
   if(!token){signinState='idle';sendSignin();return false;}
   await tokens().set(token);
   signinState='idle';
   if(win&&!win.isDestroyed()){sendSignin();win.webContents.send('icloud-web:token',token);if(win.isVisible())win.focus();}
   return true;
  }catch(error){
   signinState=['cancelled','timeout','browser'].includes(error?.code)?error.code:'failed';
   if(signinState==='failed')log('iCloud sync: the Apple ID sign-in did not finish.');
   sendSignin();
   return false;
  }
 }
 function failJobs(message){for(const job of jobs.values()){clearTimeout(job.timer);job.abort.abort();job.reject(Error(message));}jobs.clear();}
 function create(){
  if(disposed)throw Error('ScrollMind is closing.');
  if(win&&!win.isDestroyed())return;
  state=null;
  let resolve;const promise=new Promise(done=>{resolve=done;});started={promise,resolve};
  win=new BrowserWindow({show:false,width:540,height:400,resizable:false,minimizable:false,maximizable:false,fullscreenable:false,title:'iCloud Sync',icon,
   webPreferences:{preload:path.join(__dirname,'icloud-web-preload.cjs'),partition,contextIsolation:true,sandbox:true,nodeIntegration:false,spellcheck:false}});
  win.setMenuBarVisibility(false);
  const contents=win.webContents;
  contents.on('will-navigate',event=>event.preventDefault());
  contents.setWindowOpenHandler(({url})=>{
   // Apple's sign-in never opens here (the page has no visible Apple button); it happens in the browser through signIn().
   const target=webURL(url);
   if(target&&!isApple(target))void openExternal(target.href).catch(()=>{});
   return {action:'deny'};
  });
  win.on('close',event=>{if(!quitting&&!disposed){event.preventDefault();win.hide();touch();}});
  win.on('closed',()=>{win=null;state=null;failJobs('The iCloud window closed.');});
  void win.loadURL('data:text/html;charset=utf-8;base64,'+Buffer.from(pageHTML(config)).toString('base64'),{baseURLForDataURL:pageURL}).catch(error=>log('iCloud sync: '+error.message));
 }
 /** Close the hidden window once nothing has used it for a while. */
 function touch(){
  clearTimeout(idle);
  idle=setTimeout(()=>{if(win&&!win.isDestroyed()&&!win.isVisible()&&!jobs.size)win.destroy();else if(win)touch();},idleMs);
  idle.unref?.();
 }
 async function ready(){
  create();touch();
  let timeout;
  await Promise.race([started.promise,new Promise(done=>{timeout=setTimeout(done,START_TIMEOUT_MS);})]).finally(()=>clearTimeout(timeout));
  if(!state)throw Error('iCloud did not start.');
 }
 /** The signed-in Apple ID (its CloudKit record name), or null: without its record name there is no telling Apple IDs apart, so no sync. */
 async function appleId(){await ready();return state.signedIn&&state.appleId?state.appleId:null;}
 async function job(op,payload,timeout){
  await ready();
  try{
   return await new Promise((resolve,reject)=>{
    const id=++seq,abort=new AbortController();
    const timer=setTimeout(()=>{jobs.delete(id);abort.abort();reject(Error('iCloud did not answer in time.'));},timeout);
    const {_record,...sent}=payload;
    jobs.set(id,{resolve,reject,timer,abort,appleId:payload.appleId,record:_record||null});
    win.webContents.send('icloud-web:job',{id,op,...sent});
   });
  }finally{touch();}
 }
  const remove=(names,appleId)=>job('remove',{names,appleId},REMOVE_TIMEOUT_MS);
 /** Any request the page carries; a save's record keeps its asset bytes here too, for the upload CloudKit JS asks for. */
 const call=(op,payload,record=null)=>{
  const shown=payload;
  return job(op,{...shown,_record:record},op==='save'?SAVE_TIMEOUT_MS:REMOVE_TIMEOUT_MS);
 };
 function sendSummary(){if(win&&!win.isDestroyed()){Promise.resolve(summary()).then(value=>{if(win&&!win.isDestroyed())win.webContents.send('icloud-web:summary',value);}).catch(()=>{});}}
 function show(){create();win.show();win.focus();sendSummary();sendSignin();touch();}
 function dispose(){
  disposed=true;clearTimeout(idle);
  ipcMain.removeListener('icloud-web:state',onStateMessage);ipcMain.removeListener('icloud-web:result',onResult);ipcMain.removeListener('icloud-web:open-reader',onOpenReader);ipcMain.removeListener('icloud-web:sync-now',onSyncNow);
  ipcMain.removeHandler('icloud-web:upload');ipcMain.removeHandler('icloud-web:token');
  ipcMain.removeListener('icloud-web:put-token',onPutToken);ipcMain.removeListener('icloud-web:sign-in',onSignIn);ipcMain.removeListener('icloud-web:cancel-sign-in',onCancelSignIn);
  signin?.cancel();
  app.removeListener('before-quit',beforeQuit);
  failJobs('ScrollMind is closing.');
  if(win&&!win.isDestroyed())win.destroy();
 }
 return {appleId,call,remove,show,signIn,sendSummary,dispose,state:()=>state,isOpen:()=>!!win&&!win.isDestroyed()};
}

module.exports={createWebBridge,cloudFromBridge,cookieTokenStore,pageHTML,isApple,uploadAsset,downloadAsset};
