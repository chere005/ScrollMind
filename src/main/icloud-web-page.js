// The iCloud Sync page (src/main/icloud-web.html): the Apple ID sign-in state, and the record reads and writes of iCloud sync
// (src/core/icloud-sync.mjs) through Apple's CloudKit JS. src/main/icloud-web-bridge.cjs loads it as a data: page given the
// seancheren.com origin that the CloudKit web token allows, in its own session, so the sign-in it keeps belongs to ScrollMind
// alone. Signing in happens in the browser (Sign in with Apple ID asks ScrollMind to open it); the token comes back through the
// preload and is CloudKit JS's token store here, so Apple's own sign-in never shows in this window (its button is drawn into a
// hidden holder). It does what it is asked and decides nothing; the only things it shows are the sign-in and a short summary.
(function(root){
 'use strict';
 const doc=root.document,bridge=root.scrollmindWeb,$=id=>doc.getElementById(id);
 const config=JSON.parse($('scrollmind-web-config').textContent);
 let db=null,container=null,identity=null,error=null,summary=null,started=false,token=null,signin='idle';
 /** CloudKit JS's token store: the token ScrollMind keeps. putToken must read back what it was given (CloudKit checks). */
 const tokenStore={getToken:()=>token,putToken:(_container,value)=>{token=typeof value==='string'&&value?value:null;bridge.putToken(token);}};
 const SIGNIN_NOTES={waiting:'Finish signing in with your Apple ID in your browser.',cancelled:'The sign-in was cancelled.',timeout:'The sign-in took too long. Try again.',
  browser:'The browser could not be opened.',failed:'The sign-in did not finish. Try again.'};
 const uploads=new WeakMap();
 function asset(job,field,part,index){
  const file=new root.File([part.bytes],part.name,{type:'application/octet-stream'});
  uploads.set(file,{id:job.id,field,index});
  return file;
 }
 async function sendRequest(url,options){
  const part=options?.method==='POST'&&uploads.get(options.body);
  if(!part)return root.fetch(url,options);
  const reply=await bridge.upload({...part,url:String(url)});
  return new root.Response(JSON.stringify(reply),{headers:{'content-type':'application/json'}});
 }

 const describe=e=>{
  if(!e)return 'iCloud did not say why.';
  const code=e.ckErrorCode||e.serverErrorCode||'';
  return (code?code+': ':'')+(e.reason||e.message||String(e));
 };
 const send=()=>bridge.state({signedIn:!!identity,appleId:identity?.userRecordName?String(identity.userRecordName):null,error});

 function ago(time){
  const seconds=Math.max(0,Math.round((Date.now()-time)/1000));
  if(seconds<60)return 'just now';
  const minutes=Math.round(seconds/60);if(minutes<60)return minutes+(minutes===1?' minute ago':' minutes ago');
  const hours=Math.round(minutes/60);if(hours<48)return hours+(hours===1?' hour ago':' hours ago');
  return new Date(time).toLocaleDateString();
 }
 const count=(n,word)=>(n||0)+' '+word+(n===1?'':'s');
 function render(){
  const status=$('scrollmind-web-status'),problem=$('scrollmind-web-error'),kept=$('scrollmind-web-conflicts');
  if(!started)status.textContent='Starting…';
  else if(!db)status.textContent='iCloud is not reachable right now.';
  else if(!identity)status.textContent=SIGNIN_NOTES[signin]||'Sign in with your Apple ID to keep your Scrolls and Grids the same on this computer, your other computers and the web. You sign in in your browser.';
  else if(summary?.last)status.textContent='Signed in. '+count(summary.scrolls,'Scroll')+' and '+count(summary.grids,'Grid')+' in sync, last synced '+ago(summary.last.at)+'.';
  else status.textContent='Signed in. Syncing your Scrolls and Grids with iCloud…';
  const issue=error||summary?.error;
  problem.textContent=issue||'';problem.hidden=!issue;
  const conflicts=identity&&Array.isArray(summary?.conflicts)?summary.conflicts:[];
  kept.replaceChildren(...conflicts.slice(-3).map(c=>{const item=doc.createElement('li');item.textContent='“'+c.name+'” changed here and on '+(c.device||'another device')+': both kept, theirs as “'+c.copy+'”.';return item;}));
  kept.hidden=!conflicts.length;
  $('scrollmind-web-sign-in').hidden=!!identity||!db||signin==='waiting';
  $('scrollmind-web-cancel').hidden=!!identity||signin!=='waiting';
  $('scrollmind-web-sign-out').hidden=!identity;
  $('scrollmind-web-reader').hidden=!identity;
  $('scrollmind-web-sync').hidden=!identity;
 }

 /** CloudKit answers a whole batch at once; any error but "already gone" (when deleting) fails the request. */
 function check(response,{missingOk=false}={}){
  if(!response)throw Error('iCloud sent no response.');
  if(!response.hasErrors)return;
  const real=(response.errors||[]).filter(e=>!(missingOk&&/NOT_FOUND|UNKNOWN_ITEM/.test(e.ckErrorCode||e.serverErrorCode||'')));
  if(real.length)throw real[0];
  if(!response.errors?.length)throw Error('iCloud could not save the changes.');
 }
 /** A record as the sync reads it: plain field values, and each asset field's download URLs. */
 function plain(record){
  const fields={},assets={};
  for(const [key,field] of Object.entries(record.fields||{})){
   const value=field?.value;
   const list=Array.isArray(value)?value:[value];
   if(list.length&&list.every(item=>item&&typeof item==='object'&&typeof item.downloadURL==='string'))assets[key]=list.map(item=>item.downloadURL.split('${f}').join(key));
   else fields[key]=value;
  }
  return {name:record.recordName,tag:record.recordChangeTag||null,fields,assets};
 }
 const code=e=>String(e?.ckErrorCode||e?.serverErrorCode||'');
 async function run(job){
  if(!db||!identity)throw Object.assign(Error('Not signed in to iCloud.'),{ckErrorCode:'AUTHENTICATION_REQUIRED'});
  if(job.appleId!==identity.userRecordName)throw Error('The Apple ID changed. Sign in again to continue.');
  if(job.op==='fetch'){
   const names=Array.isArray(job.names)?job.names.slice(0,200):[];
   if(!names.length)return {records:[]};
   const response=await db.fetchRecords(names,Array.isArray(job.keys)?{desiredKeys:job.keys}:{});
   const real=(response?.errors||[]).filter(e=>!/NOT_FOUND|UNKNOWN_ITEM/.test(code(e)));
   if(real.length)throw real[0];
   return {records:(response?.records||[]).map(plain)};
  }
  if(job.op==='save'){
   const record={recordType:job.record.recordType,recordName:job.record.recordName,fields:{}};
   if(job.tag)record.recordChangeTag=job.tag;
   for(const [key,value] of Object.entries(job.record.fields||{}))record.fields[key]={value};
   for(const [field,value] of Object.entries(job.record.assets||{})){
    const files=(value.items||[]).map((part,index)=>asset(job,field,part,index));
    record.fields[field]={value:value.list?files:files[0]};
   }
   const batch=db.newRecordsBatch();
   const mode=job.mode==='force'?'forceReplace':['create','replace','update'].includes(job.mode)?job.mode:'create';
   batch[mode](record);
   const response=await batch.commit();
   check(response);
   return {tag:response.records?.[0]?.recordChangeTag||null};
  }
  if(job.op==='remove'){
   for(let i=0;i<job.names.length;i+=200){
    const batch=db.newRecordsBatch();
    for(const recordName of job.names.slice(i,i+200))batch.forceDelete({recordName});
    check(await batch.commit(),{missingOk:true});
   }
   return null;
  }
  throw Error('ScrollMind asked for something this page does not do.');
 }
 bridge.onJob(job=>{run(job).then(data=>bridge.result({id:job.id,ok:true,data}),e=>bridge.result({id:job.id,ok:false,error:describe(e),code:code(e)}));});
 bridge.onSummary(next=>{summary=next;render();});
 $('scrollmind-web-reader').addEventListener('click',()=>bridge.openReader());
 $('scrollmind-web-sync').addEventListener('click',()=>bridge.syncNow());
 $('scrollmind-web-sign-in').addEventListener('click',()=>{signin='waiting';render();bridge.signIn();});
 $('scrollmind-web-cancel').addEventListener('click',()=>bridge.cancelSignIn());
 $('scrollmind-web-sign-out').addEventListener('click',()=>{if(container)container.signOut();else tokenStore.putToken(null,null);});
 bridge.onSignin(next=>{signin=typeof next?.state==='string'?next.state:'idle';render();});
 /** Signed in, however the page learned it (start, a token from the browser, CloudKit's own notice); then watch for the sign-out. */
 let watchingIn=false,watchingOut=false;
 const signedIn=found=>{identity=found;error=null;render();send();watchOut();};
 function watchIn(){
  if(watchingIn||!container)return;watchingIn=true;
  container.whenUserSignsIn().then(found=>{watchingIn=false;signedIn(found||identity||{});}).catch(()=>{watchingIn=false;});
 }
 function watchOut(){
  if(watchingOut||!container)return;watchingOut=true;
  container.whenUserSignsOut().then(()=>{watchingOut=false;identity=null;render();send();return container.setUpAuth().then(found=>{if(found)signedIn(found);else watchIn();});})
   .catch(()=>{watchingOut=false;});
 }
 /** A token from the browser: CloudKit JS reads it from the store on its next request, so asking who is signed in signs in. The
  * answer is used here: CloudKit's whenUserSignsIn() belongs to its own popup sign-in, which no longer runs. */
 bridge.onToken(next=>{
  token=typeof next==='string'&&next?next:null;signin='idle';error=null;render();
  if(container)container.setUpAuth().then(found=>{if(found)signedIn(found);}).catch(e=>{error=describe(e);render();send();});
 });
 async function start(){
  const CloudKit=root.CloudKit;
  try{
   if(!CloudKit)throw Error('CloudKit could not load. Check the internet connection.');
   const dark=!!(root.matchMedia&&root.matchMedia('(prefers-color-scheme: dark)').matches);
   try{token=(await bridge.token())||null;}catch{token=null;}
   CloudKit.configure({services:{fetch:sendRequest,authTokenStore:tokenStore},containers:[{
    containerIdentifier:config.container,
    apiTokenAuth:{apiToken:config.apiToken,persist:true,signInButton:{id:'scrollmind-web-apple-in',theme:dark?'white':'black'},signOutButton:{id:'scrollmind-web-apple-out',theme:'black'}},
    environment:config.environment,
   }]});
   container=CloudKit.getDefaultContainer();
   db=container.privateCloudDatabase;
   identity=(await container.setUpAuth())||null;
   if(identity)watchOut();else watchIn();
  }catch(e){error=describe(e);}
  started=true;
  render();send();
 }
 render();
 void start();
})(typeof window!=='undefined'?window:globalThis);
