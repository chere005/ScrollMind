'use strict';
// The iCloud Sync page's only reach into ScrollMind (src/main/icloud-web-bridge.cjs): it reports its sign-in state and
// the outcome of each request, receives requests and the summary it shows, and can ask to open the web version or to sync now.
// It reads and keeps the Apple ID token (CloudKit JS's token store) and asks ScrollMind to sign in with Apple ID in the browser.
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('scrollmindWeb',{
 state:value=>ipcRenderer.send('icloud-web:state',value),
 result:value=>ipcRenderer.send('icloud-web:result',value),
 upload:value=>ipcRenderer.invoke('icloud-web:upload',value),
 openReader:()=>ipcRenderer.send('icloud-web:open-reader'),
 syncNow:()=>ipcRenderer.send('icloud-web:sync-now'),
 token:()=>ipcRenderer.invoke('icloud-web:token'),
 putToken:value=>ipcRenderer.send('icloud-web:put-token',typeof value==='string'?value:null),
 signIn:()=>ipcRenderer.send('icloud-web:sign-in'),
 cancelSignIn:()=>ipcRenderer.send('icloud-web:cancel-sign-in'),
 onToken:fn=>{ipcRenderer.on('icloud-web:token',(_,token)=>fn(token));},
 onSignin:fn=>{ipcRenderer.on('icloud-web:signin',(_,value)=>fn(value));},
 onJob:fn=>{ipcRenderer.on('icloud-web:job',(_,job)=>fn(job));},
 onSummary:fn=>{ipcRenderer.on('icloud-web:summary',(_,summary)=>fn(summary));},
});
