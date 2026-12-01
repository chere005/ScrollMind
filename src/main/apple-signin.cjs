// Apple ID sign-in in the system browser (owner's rule, 2026-12-01: every sign-in goes through a browser, even in apps, so
// password managers and passkeys work). The same file is in NoteMind (src/apple-signin.cjs) and ScrollMind
// (src/main/apple-signin.cjs): keep them identical.
//
// The protocol. The app makes a 256-bit state, binds a one-shot listener on 127.0.0.1 (never another address) on a port the
// system picks, and opens https://seancheren.com/account/apple/?app=<app>&return=http://127.0.0.1:<port>/apple&state=<state>
// in the browser (the site's public/account/apple/, lib/apple-signin.php). That page runs Apple's sign-in through CloudKit JS
// and hands the ckWebAuthToken back with a top-level form POST to the return address: fields `state` and `token`, or `state`
// and `error=cancelled` when the person cancels. The listener answers only `POST /apple` with a form body whose state matches
// (compared in constant time); a wrong state gets a 400 and the listener keeps waiting; anything else gets a 404. The first
// matching POST ends it (one attempt), as does a cancel or the time limit (10 minutes, the loopback limit the suite's other
// desktop sign-in uses). Nothing here logs the token or the state, and the answer page reflects nothing from the request.
'use strict';
const http=require('node:http'),crypto=require('node:crypto');

const RETURN_PATH='/apple';
const LIMIT_MS=10*60*1000,READ_MS=5000,BODY_BYTES=16*1024;
/** The sites whose /account/apple/ page may be opened: production and the test instance, the only origins the CloudKit web
 * token allows (dev is not one: CloudKit answers AUTHENTICATION_FAILED there, so it is not offered). */
const SITES=Object.freeze(['https://seancheren.com','https://test.seancheren.com']);
const APPS=Object.freeze(['notemind','scrollmind']);

const newState=()=>crypto.randomBytes(32).toString('base64url');
const validState=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43,128}$/.test(value);
/** A token as CloudKit writes one: printable ASCII, no spaces, bounded. */
const validToken=value=>typeof value==='string'&&value.length>0&&value.length<=8192&&/^[\x21-\x7e]+$/.test(value);
const same=(a,b)=>{const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&crypto.timingSafeEqual(x,y);};
const escape=text=>String(text).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

/** The site to sign in at: production unless `value` names one of SITES exactly (a test run or the test instance). */
function siteFrom(value){return SITES.includes(value)?value:SITES[0];}

/** The address of `page`'s path on `site`, so the app's CloudKit page uses a token on the same origin that minted it. */
function pageOn(site,page){if(!SITES.includes(site))throw Error('Not a MindSuite site.');return new URL(new URL(page).pathname,site).href;}

/** The browser address that starts a sign-in. */
function signinURL({site=SITES[0],app,port,state}){
 if(!SITES.includes(site))throw Error('Not a MindSuite site.');
 if(!APPS.includes(app))throw Error('Not an app that signs in to iCloud.');
 if(!Number.isInteger(port)||port<1024||port>65535)throw Error('Not a loopback port.');
 if(!validState(state))throw Error('Not a sign-in state.');
 const url=new URL('/account/apple/',site);
 url.searchParams.set('app',app);url.searchParams.set('return','http://127.0.0.1:'+port+RETURN_PATH);url.searchParams.set('state',state);
 return url.href;
}

function page(title,text){
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
  +'<meta name="color-scheme" content="light dark"><title>'+escape(title)+'</title><style>body{font:16px/1.45 system-ui,sans-serif;margin:0;padding:2rem 1rem}'
  +'main{max-width:30rem;margin:0 auto}</style></head><body><main><p>'+escape(text)+'</p></main></body></html>';
}
function respond(res,status,title,text){
 const body=page(title,text);
 res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'",'X-Content-Type-Options':'nosniff','Connection':'close','Content-Length':Buffer.byteLength(body)});
 res.end(body);
}

/**
 * Listen for one return. Resolves to {port, result, cancel}: `result` resolves to the token, or to null on cancel; it rejects
 * with code 'timeout' when `limitMs` passes and with code 'cancelled' when the page reports the person cancelled.
 */
function listen(state,{appName='The app',limitMs=LIMIT_MS}={}){
 if(!validState(state))return Promise.reject(Error('Not a sign-in state.'));
 return new Promise((resolveListen,rejectListen)=>{
  let done=false,timer=null,settle;
  const result=new Promise((resolve,reject)=>{settle=(error,value)=>{if(done)return;done=true;clearTimeout(timer);close();if(error)reject(error);else resolve(value);};});
  result.catch(()=>{});
  const server=http.createServer({maxHeaderSize:8192},(req,res)=>{
   if(done){respond(res,410,'Sign-in','This sign-in has ended.');return;}
   const path=String(req.url||'').split('?')[0];
   if(req.method!=='POST'||path!==RETURN_PATH){req.resume();respond(res,404,'Not found','Not found.');return;}
   const type=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
   let size=0;const chunks=[];
   req.setTimeout(READ_MS,()=>req.destroy());
   req.on('data',chunk=>{size+=chunk.length;if(size>BODY_BYTES){req.destroy();return;}chunks.push(chunk);});
   req.on('end',()=>{
    if(done){respond(res,410,'Sign-in','This sign-in has ended.');return;}
    if(type!=='application/x-www-form-urlencoded'){respond(res,400,'Not a sign-in','This page is not part of a sign-in.');return;}
    const form=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    if(!same(form.get('state')||'',state)){respond(res,400,'Not a sign-in','This page is not part of a sign-in.');return;}
    const token=form.get('token'),error=form.get('error');
    if(error!==null||!validToken(token)){
     respond(res,200,appName,'Sign-in cancelled. You can close this tab and go back to '+appName+'.');
     settle(Object.assign(Error(error==='cancelled'?'The sign-in was cancelled.':'The sign-in did not finish.'),{code:error==='cancelled'?'cancelled':'failed'}));
     return;
    }
    respond(res,200,appName,appName+' has your Apple ID sign-in. You can close this tab and go back to '+appName+'.');
    settle(null,token);
   });
   req.on('error',()=>{});
  });
  server.headersTimeout=READ_MS;server.requestTimeout=READ_MS;
  const close=()=>{server.close();setImmediate(()=>server.closeAllConnections?.());};
  server.on('error',error=>{if(!server.listening)rejectListen(error);});
  server.listen({host:'127.0.0.1',port:0,exclusive:true},()=>{
   timer=setTimeout(()=>settle(Object.assign(Error('The sign-in took too long.'),{code:'timeout'})),limitMs);
   timer.unref?.();
   resolveListen({port:server.address().port,result,cancel:()=>settle(null,null)});
  });
 });
}

/**
 * One app's Apple ID sign-in: signIn() listens, opens the site's page in the system browser, and resolves to the token (null when
 * cancelled here). Only one sign-in runs at a time: a new one cancels the one before.
 */
function createAppleSignin({app,appName,site=SITES[0],openExternal,limitMs=LIMIT_MS}){
 if(!APPS.includes(app))throw Error('Not an app that signs in to iCloud.');
 if(typeof openExternal!=='function')throw Error('Apple ID sign-in needs a way to open the browser.');
 let current=null;
 async function signIn(){
  current?.cancel();
  const state=newState(),pending=await listen(state,{appName,limitMs});
  current=pending;
  try{await openExternal(signinURL({site:siteFrom(site),app,port:pending.port,state}));}
  catch(error){pending.cancel();throw Object.assign(Error('The browser could not be opened.'),{code:'browser'});}
  try{return await pending.result;}
  finally{if(current===pending)current=null;}
 }
 return {signIn,cancel:()=>{current?.cancel();current=null;},pending:()=>!!current};
}

module.exports={createAppleSignin,listen,signinURL,siteFrom,pageOn,newState,validState,validToken,SITES,APPS,LIMIT_MS,RETURN_PATH};
