'use strict';
// The iCloud Sync page's only reach into ScrollMind (src/main/icloud-web-bridge.cjs): it reports its sign-in state and
// the outcome of each request, receives requests and the summary it shows, and can ask to open the web version or to sync now.
const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('scrollmindWeb',{
 state:value=>ipcRenderer.send('icloud-web:state',value),
 result:value=>ipcRenderer.send('icloud-web:result',value),
 upload:value=>ipcRenderer.invoke('icloud-web:upload',value),
 openReader:()=>ipcRenderer.send('icloud-web:open-reader'),
 syncNow:()=>ipcRenderer.send('icloud-web:sync-now'),
 onJob:fn=>{ipcRenderer.on('icloud-web:job',(_,job)=>fn(job));},
 onSummary:fn=>{ipcRenderer.on('icloud-web:summary',(_,summary)=>fn(summary));},
});
