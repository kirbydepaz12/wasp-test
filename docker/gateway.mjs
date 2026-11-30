import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {parseFile} from 'music-metadata';
import {parseFileTags} from '../src/file-metadata.js';
import {proxyToWorker} from './proxy.mjs';
import {createPeerRelay} from './peer-relay.mjs';
import {folderFallbackCover} from './folder-art.mjs';
import {unchanged,loadFileIndex,saveFileIndex} from './file-index-cache.mjs';
import {createOfflineMetadata} from './offline-metadata.mjs';
import {validMusicRoot,verifyMusicRoot,readMusicRoots,saveMusicRoots,combinedMusicRoots,optionalDmxDownloadsRoot,scanBaseline} from './music-folders.mjs';
import {deleteVerifiedFolderDuplicate,allowedDuplicateRoots} from './duplicate-cleanup.mjs';
import {isIP} from 'node:net';
import {inspectIndexedFile,verifySurvivingBytes} from './track-source-inspection.mjs';

const baseRoots=(process.env.MUSIC_SCAN_PATHS||'/music').split(',').map(x=>x.trim()).filter(Boolean);
const dmxDownloadMount=await optionalDmxDownloadsRoot();
if(dmxDownloadMount&&!baseRoots.includes(dmxDownloadMount)){
  baseRoots.push(dmxDownloadMount);
  console.info('WASP: optional DMX-WASP downloads bind mount detected; scanning read-only:',dmxDownloadMount);
}
let extraRoots=await readMusicRoots();
const activeRoots=()=>combinedMusicRoots(baseRoots,extraRoots);
const port=Number(process.env.GATEWAY_PORT||8788), worker='http://127.0.0.1:8787';
const secret=process.env.SCANNER_SECRET;
const offline=createOfflineMetadata({secret,autoUpdate:process.env.WASP_OFFLINE_AUTO_UPDATE==='1'});
setInterval(()=>offline.updateTick(),3600000);
const scanInterval=Math.max(60,Number(process.env.MUSIC_SCAN_INTERVAL||300))*1000;
const catalogue=new Map(), covers=new Map();
const cacheFile=process.env.WASP_FOLDER_INDEX_CACHE||'/app/.wrangler/state/folder-index-v183.json';
let persisted=await loadFileIndex(cacheFile);
const peerRelay=createPeerRelay({worker});
const supported=/\.(mp3|flac|m4a|mp4|ogg|opus|wav|aac)$/i;
async function picardFromFile(full,size){if(!/\.mp3$/i.test(full))return {};let fd;try{fd=await fs.promises.open(full,'r');const len=Math.min(size,6*1024*1024);const buf=Buffer.allocUnsafe(len);const {bytesRead}=await fd.read(buf,0,len,0);return parseFileTags(buf.subarray(0,bytesRead));}catch{return {};}finally{await fd?.close().catch(()=>{});}}
function fileId(p){return 'folder-'+crypto.createHash('sha1').update(p).digest('hex');}
async function countAudioFiles(root){
 let total=0, entries;
 try{entries=await fs.promises.readdir(root,{withFileTypes:true});}catch{return 0;}
 for(const entry of entries){
  if(entry.isSymbolicLink())continue;
  if(entry.isDirectory())total+=await countAudioFiles(path.join(root,entry.name));
  else if(entry.isFile()&&supported.test(entry.name))total++;
 }
 return total;
}
const folderProgress=new Map();
const getFolderProgress=()=>Object.fromEntries(activeRoots().map(root=>[root,folderProgress.get(root)||{state:'pending',processed:0,total:0,percent:null}]));
async function walk(root,found,force=false,onFile=()=>{}){
 let entries;try{entries=await fs.promises.readdir(root,{withFileTypes:true});}catch{return;}
 for(const e of entries){
  const full=path.join(root,e.name);
  if(e.isSymbolicLink())continue;
  if(e.isDirectory()){await walk(full,found,force,onFile);continue;}
  if(!e.isFile()||!supported.test(e.name))continue;
  try{
   const stat=await fs.promises.stat(full),id=fileId(full);
   const previous=catalogue.get(id)||persisted.tracks.get(id);
   if(!force&&unchanged(previous,stat)&&previous?.tagVersion===2){found.set(id,previous);continue;}
   const meta=await parseFile(full,{duration:true,skipCovers:false});
   const tags=await picardFromFile(full,stat.size);
   const pic=meta.common.picture?.find(p=>p.type==='Cover (front)')||meta.common.picture?.[0];
   // Replaced files can lose their APIC frame; don't retain an old cover.
   covers.delete(id);
   if(pic&&pic.data?.length<5e6&&/^image\/(jpeg|png|webp)$/.test(pic.format||''))
     covers.set(id,{data:Buffer.from(pic.data),type:pic.format});
   found.set(id,{id,path:full,mtime:stat.mtimeMs,size:stat.size,title:meta.common.title||path.parse(full).name,
    artist:meta.common.artist||meta.common.albumartist||'Unknown Artist',album:meta.common.album||'Unknown Album',
    duration:meta.format.duration||0,track_no:meta.common.track?.no||0,release_year:tags.release_year||meta.common.year||0,genre:tags.genre||meta.common.genre?.[0]||'',original_date:tags.original_date||'',release_date:tags.release_date||'',artist_names:tags.artist_names||[],musicbrainz_artist_ids:tags.musicbrainz_artist_ids||[],artist_origins:tags.artist_origins||[],tagVersion:2,hasCover:covers.has(id)});
  }catch(e){console.warn('Skipping unreadable file',full,e.message);}finally{onFile();}
 }
}
let scanning=false;
async function scan(onlyRoot=''){
 if(scanning)return false;
 // New mount registrations and refresh requests must refer to a current root.
 if(onlyRoot&&!activeRoots().includes(onlyRoot))return false;
 scanning=true;
 const requestedRoots=onlyRoot?[onlyRoot]:activeRoots();
 for(const root of requestedRoots)folderProgress.set(root,{state:'pending',processed:0,total:0,percent:null});
 let scanRoot='';
 try{
  let token=persisted.token;
  try{const r=await fetch(worker+'/api/internal/folder-rescan-token',{headers:{'x-scanner-secret':secret},signal:AbortSignal.timeout(5000)});if(r.ok)token=String((await r.json()).token||'');}catch{}
  // A global rescan token always rebuilds every root, even if the admin had
  // requested one folder. Advancing the token after a partial rebuild would
  // leave other folders' metadata stale.
  const force=token!==persisted.token;
  const roots=force?activeRoots():requestedRoots;
  if(force)for(const root of roots)folderProgress.set(root,{state:'pending',processed:0,total:0,percent:null});
  const found=scanBaseline(persisted.tracks,catalogue,force?'':onlyRoot);
  for(const root of roots){
   scanRoot=root;
   folderProgress.set(root,{state:'counting',processed:0,total:0,percent:null});
   const total=await countAudioFiles(root);
   let processed=0;
   folderProgress.set(root,{state:'scanning',processed,total,percent:total?0:100});
   await walk(root,found,force,()=>{
    processed++;
    folderProgress.set(root,{state:'scanning',processed,total,percent:total?Math.min(100,Math.round(processed*100/total)):100});
   });
   folderProgress.set(root,{state:'indexing',processed,total,percent:100});
  }
  // Never commit the cache until all changed tracks were acknowledged; a failed
  // database write must be retried on the next directory poll.
  const changed=[...found.values()].filter(t=>force||(onlyRoot&&t.path.startsWith(onlyRoot+'/'))||t.tagVersion!==1&&!unchanged(catalogue.get(t.id)||persisted.tracks.get(t.id),{mtimeMs:t.mtime,size:t.size})||(catalogue.get(t.id)||persisted.tracks.get(t.id))?.tagVersion!==2);
  for(let i=0;i<changed.length;i+=250){
   const response=await fetch(worker+'/api/internal/folder-index',{method:'POST',headers:{'content-type':'application/json','x-scanner-secret':secret},body:JSON.stringify({tracks:changed.slice(i,i+250)})});
   if(!response.ok)throw Error('Index update failed: '+response.status+' '+await response.text());
  }
  for(const id of catalogue.keys())if(!found.has(id))covers.delete(id);
  if(changed.length||force||found.size!==persisted.tracks.size){await saveFileIndex(cacheFile,found,token);persisted={token,tracks:new Map(found)};}
  catalogue.clear();for(const [id,t] of found)catalogue.set(id,t);
  for(const root of roots){const p=folderProgress.get(root);if(p?.state==='indexing')folderProgress.set(root,{...p,state:'complete'});}
  console.log('Scanned',roots.join(','),catalogue.size,'server-folder songs; changed',changed.length);
 }catch(e){if(scanRoot){const previous=folderProgress.get(scanRoot)||{};folderProgress.set(scanRoot,{...previous,state:'error',error:String(e.message||e).slice(0,160)});}console.error('Scanner error',e);}finally{scanning=false;}
 return true;
}
const fingerprintsEndpoint=worker+'/api/internal/fingerprint-index';
const scannerHeaders={'content-type':'application/json','x-scanner-secret':secret};
let hashInProgress=false,hashClearing=false,lastRequestedHash='';
async function fingerprintBatch(items,status){
  const r=await fetch(fingerprintsEndpoint,{method:'POST',headers:scannerHeaders,body:JSON.stringify({items,status}),signal:AbortSignal.timeout(30000)});
  if(!r.ok)throw Error('Fingerprint write failed: '+r.status+' '+await r.text());
}
async function hashScan(){
  if(hashInProgress||hashClearing)return;
  hashInProgress=true;
  let scanned=0,changed=0,total=0;
  try {
    // Don't take a partial catalogue snapshot while folder indexing is still
    // parsing files at startup. Hashes must refer to a complete folder scan.
    for(let retries=0;scanning&&retries<120;retries++)
      await new Promise(resolve=>setTimeout(resolve,500));
    if(scanning)throw Error('Folder indexing is still running. Please retry the SHA-256 scan.');
    // Always refresh the folder inventory before a manual or scheduled hash
    // scan so files removed since the last 5-minute poll cannot count.
    await scan();
    const saved=new Map();let after='';
    while(true){
      const r=await fetch(worker+'/api/internal/fingerprints?after='+encodeURIComponent(after),{headers:{'x-scanner-secret':secret},signal:AbortSignal.timeout(25000)});
      if(!r.ok)throw Error('Unable to read stored fingerprints: '+r.status);
      const page=await r.json();for(const f of page)saved.set(f.track_id,f);
      if(page.length<500)break;after=page.at(-1).track_id;
    }
    const entries=[...catalogue.values()];total=entries.length;
    // Stale paths (including files removed before this gateway was restarted)
    // must not be used as evidence for deleting a managed upload.
    const missing=[...saved.keys()].filter(id=>!catalogue.has(id));
    for(let i=0;i<missing.length;i+=8){
      const r=await fetch(worker+'/api/internal/fingerprint-prune',{method:'POST',headers:scannerHeaders,body:JSON.stringify({ids:missing.slice(i,i+8)}),signal:AbortSignal.timeout(30000)});
      if(!r.ok)throw Error('Unable to clear stale file fingerprints: '+r.status);
    }
    await fingerprintBatch([],{state:'running',total,scanned,changed});
    let pending=[];
    for(const t of entries){
      const prior=saved.get(t.id);
      if(!prior || prior.size!==t.size || Number(prior.mtime_ms)!==Math.floor(t.mtime)){
        // Stream the original file; never write, rename or delete it.
        const digest=await new Promise((resolve,reject)=>{
          const hash=crypto.createHash('sha256');
          const stream=fs.createReadStream(t.path,{highWaterMark:1024*1024});
          stream.on('data',chunk=>hash.update(chunk));
          stream.on('end',()=>resolve(hash.digest('hex')));
          stream.on('error',reject);
        });
        pending.push({id:t.id,path:t.path,sha256:digest,size:t.size,mtime:Math.floor(t.mtime)});changed++;
      }
      scanned++;
      if(pending.length>=40 || scanned===total){await fingerprintBatch(pending,{state:'running',total,scanned,changed});pending=[];}
      if(scanned%15===0)await new Promise(resolve=>setTimeout(resolve,20));
    }
    await fingerprintBatch([],{state:'complete',total,scanned,changed});
    console.log('SHA-256 folder scan finished:',scanned,'files,',changed,'new/changed');
  }catch(error){
    console.error('SHA-256 folder scan:',error.message);
    try{await fingerprintBatch([],{state:'error',total,scanned,changed,error:error.message});}catch{}
  }finally{hashInProgress=false;}
}
async function pollHashRequest(){
  try {
    if(hashClearing)return;
    const r=await fetch(worker+'/api/internal/hash-request',{headers:{'x-scanner-secret':secret},signal:AbortSignal.timeout(7000)});
    if(!r.ok)return;
    const request=(await r.json()).request;
    if(request && request!==lastRequestedHash && !hashInProgress && !hashClearing){lastRequestedHash=request;void hashScan();}
  }catch{}
}
// The Worker cannot read /music (a read-only host mount). If its online
// artwork search has no match, serve an embedded cover from a matching local
// folder track. Never change the MP3 or write a new audio file.
async function ensureFolderCover(t){if(!t||!t.hasCover||covers.has(t.id))return covers.get(t?.id);try{const stat=await fs.promises.stat(t.path);if(!unchanged(t,stat))return null;const meta=await parseFile(t.path,{duration:false,skipCovers:false});const pic=meta.common.picture?.find(p=>p.type==='Cover (front)')||meta.common.picture?.[0];if(pic&&pic.data?.length<5e6&&/^image\/(jpeg|png|webp)$/.test(pic.format||''))covers.set(t.id,{data:Buffer.from(pic.data),type:pic.format});}catch{}return covers.get(t.id);}
async function serveFolderArtFallback(req,res,u){
 const kind=u.pathname.slice(5);
 // Try the online cover first. An external source can be unavailable even
 // while an embedded cover in /music is perfectly readable.
 try{
  const r=await fetch(worker+u.pathname+u.search,{signal:AbortSignal.timeout(15000)});
  if(r.ok&&/^image\/(jpeg|png|webp)/.test(r.headers.get('content-type')||'')){
   const bytes=Buffer.from(await r.arrayBuffer());
   res.writeHead(200,{'content-type':r.headers.get('content-type'),
     'cache-control':'public, max-age=3600','content-length':bytes.length});
   res.end(req.method==='HEAD'?undefined:bytes);return;
  }
 }catch(error){console.warn('Artwork search unavailable:',error.message);}
 let cover=folderFallbackCover(kind,u.searchParams,catalogue,covers);if(!cover){const artist=String(u.searchParams.get(kind==='artist'?'name':'artist')||'').trim().toLowerCase(),album=String(u.searchParams.get('album')||'').trim().toLowerCase();for(const t of catalogue.values()){if(!t.hasCover||!String(t.artist||'').toLowerCase().split(/\s*(?:[,;&]|\bfeat\.?\s|\bft\.?\s)\s*/).includes(artist)||(kind==='album'&&String(t.album||'').trim().toLowerCase()!==album))continue;cover=await ensureFolderCover(t);if(cover)break;}}
 if(cover){res.writeHead(200,{'content-type':cover.type,
    'cache-control':'public, max-age=3600','content-length':cover.data.length});
    res.end(req.method==='HEAD'?undefined:cover.data);return;}
 res.writeHead(404,{'cache-control':'no-store'});res.end();
}
function streamFile(req,res,t){
 let start=0,end=t.size-1;const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range||'');
 if(match){start=match[1]?Number(match[1]):0;end=match[2]?Number(match[2]):end;
  if(!match[1]&&match[2]){start=Math.max(0,t.size-Number(match[2]));end=t.size-1;}}
 if(start>end||end>=t.size){res.writeHead(416,{'content-range':`bytes */${t.size}`});res.end();return;}
 const ext=path.extname(t.path).toLowerCase();const types={'.mp3':'audio/mpeg','.flac':'audio/flac','.m4a':'audio/mp4','.mp4':'audio/mp4','.ogg':'audio/ogg','.opus':'audio/ogg','.wav':'audio/wav','.aac':'audio/aac'};
 res.writeHead(match?206:200,{'content-type':types[ext]||'application/octet-stream','accept-ranges':'bytes','content-length':end-start+1,...(match?{'content-range':`bytes ${start}-${end}/${t.size}`}:{})});
 if(req.method==='HEAD'){res.end();return;}fs.createReadStream(t.path,{start,end}).on('error',()=>res.destroy()).pipe(res);
}
// Exact MPEG payload fingerprint for matching a Picard-retagged Windows copy.
// Reads a configured, read-only /music file. Never makes its bytes downloadable.
async function payloadHash(file,size){
 const fd=await fs.promises.open(file,'r');let start=0,end=size;
 try{const head=Buffer.alloc(10),tail=Buffer.alloc(Math.min(128,size));await fd.read(head,0,10,0);await fd.read(tail,0,tail.length,size-tail.length);
  if(head.toString('ascii',0,3)==='ID3'&&[2,3,4].includes(head[3])){const length=10+((head[6]&127)<<21)+((head[7]&127)<<14)+((head[8]&127)<<7)+(head[9]&127)+(head[5]&0x10?10:0);if(length<size)start=length;}
  if(tail.length===128&&tail.toString('ascii',0,3)==='TAG')end-=128;
 }finally{await fd.close();}
 if(end<=start)throw Error('No MP3 audio payload');const h=crypto.createHash('sha256');
 for await(const chunk of fs.createReadStream(file,{start,end:end-1,highWaterMark:512*1024}))h.update(chunk);
 return h.digest('hex');
}
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(await offline.handle(req,res,u))return;
 if(u.pathname==='/_internal/metadata-audio-hash'&&req.method==='GET'){
   if(!secret||req.headers['x-scanner-secret']!==secret){res.writeHead(403);res.end();return;}
   const id=u.searchParams.get('id')||'',entry=catalogue.get(id);
   if(!entry||!/\.mp3$/i.test(entry.path)||entry.size>64*1024*1024){res.writeHead(404);res.end();return;}
   try{const hash=await payloadHash(entry.path,entry.size);res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({hash}));}
   catch{res.writeHead(500);res.end();}return;
 }
 // Reset only SHA-256 scan metadata. This endpoint is called by an authenticated
 // administrator through the Worker, never directly by an untrusted client.
 // Block hash scans for the entire reset so a late batch cannot refill old data.
 if(u.pathname==='/_internal/hash-scan-clear'&&req.method==='POST'){
   const respond=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
   if(!secret||req.headers['x-scanner-secret']!==secret){respond(403,{error:'Forbidden'});return;}
   if(hashInProgress||hashClearing){respond(409,{error:'SHA-256 scan is running. Wait for it to finish before clearing its results.'});return;}
   hashClearing=true;
   try{
     const r=await fetch(worker+'/api/internal/fingerprint-clear',{
       method:'POST',headers:scannerHeaders,signal:AbortSignal.timeout(30000)});
     const data=await r.json().catch(()=>({}));
     if(!r.ok){respond(r.status===409?409:502,{error:data.error||'Could not clear stored scan metadata.'});return;}
     lastRequestedHash='';
     respond(200,{ok:true,removed:Number(data.removed)||0});
   }catch(e){respond(503,{error:'Failed to clear SHA-256 scan: '+String(e.message||e).slice(0,150)});}
   finally{hashClearing=false;}
   return;
 }
 if(u.pathname==='/_internal/hash-scan'&&req.method==='POST'){
   if(!secret||req.headers['x-scanner-secret']!==secret){res.writeHead(403);res.end();return;}
   void hashScan();res.writeHead(202,{'content-type':'application/json'});res.end(JSON.stringify({ok:true}));return;
 }
 if(u.pathname==='/_internal/dmx-push'&&req.method==='POST'){
  const respond=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
  if(!secret||req.headers['x-scanner-secret']!==secret){respond(403,{error:'Forbidden'});return;}
  try{
   let input='';for await(const part of req){input+=part;if(input.length>25000)throw Error('Payload too large');}
   const body=JSON.parse(input),url=new URL(body.target),parts=url.hostname.split('.').map(Number);
   const local=isIP(url.hostname)===4&&(parts[0]===10||parts[0]===127||(parts[0]===192&&parts[1]===168)||(parts[0]===172&&parts[1]>=16&&parts[1]<=31)||(parts[0]===100&&parts[1]>=64&&parts[1]<=127));
   if(!local||!['http:','https:'].includes(url.protocol)||!['6595','6596'].includes(url.port)||url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('Only an approved private DMX LAN address and port are allowed.');
   if(!Array.isArray(body.events)||body.events.length>20||body.events.some(e=>!['song','album','artist'].includes(e?.kind)))throw Error('Invalid request batch');
   const receiver=new URL('/api/wasp/requests/push',url);
   const response=await fetch(receiver,{method:'POST',redirect:'manual',headers:{'content-type':'application/json'},body:JSON.stringify({protocol:1,source:'WASP',requests:body.events}),signal:AbortSignal.timeout(10000)});
   if(!response.ok){respond(502,{error:response.status===404?'DMX-WASP does not yet support the push receiver endpoint.':`DMX-WASP returned HTTP ${response.status}`});return;}
   const answer=await response.json().catch(()=>null);
   if(answer?.ok!==true||!Array.isArray(answer.accepted)){respond(502,{error:'Receiver did not acknowledge request IDs.'});return;}
   respond(200,{ok:true,accepted:answer.accepted});
  }catch(e){respond(502,{error:String(e.message||e).slice(0,200)});}return;
 }
 if(u.pathname==='/_internal/duplicates/delete'&&req.method==='POST'){
  if(!secret||req.headers['x-scanner-secret']!==secret){res.writeHead(403);res.end();return;}
  const respond=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
  try{
   let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>10000)throw Error('Request too large');}
   const payload=JSON.parse(raw),roots=allowedDuplicateRoots(process.env.WASP_DUPLICATE_WRITABLE_ROOTS);
   const result=await deleteVerifiedFolderDuplicate(payload,{roots});
   // Remove stale entries from the in-memory catalogue and file inventory.
   const item=[...catalogue.values()].find(x=>x.path===result.path);
   if(item){catalogue.delete(item.id);covers.delete(item.id);persisted.tracks.delete(item.id);
    await saveFileIndex(cacheFile,persisted.tracks,persisted.token);}
   respond(200,{ok:true,surviving_path:result.survivingPath||'',upload_survives:result.uploadSurvives===true});
  }catch(e){respond(409,{error:String(e.message||e).slice(0,220)});}return;
 }

 // A bounded, scanner-secret-only lookup for administrator location checks and
 // local-first playlist matching. The ID must already be in the live scanner
 // catalogue; arbitrary paths supplied by clients are never opened.
 if(u.pathname==='/_internal/track-availability'&&req.method==='POST'){
   const send=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
   if(!secret||req.headers['x-scanner-secret']!==secret){send(403,{error:'Forbidden'});return;}
   try{
     let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>16000)throw Error('Payload too large');}
     const body=JSON.parse(raw),ids=body?.ids;
     if(!Array.isArray(ids)||ids.length>100||ids.some(id=>typeof id!=='string'||!/^folder-[a-f0-9]{40}$/.test(id)))throw Error('Invalid track IDs');
     const items={};
     for(const id of ids){
       const t=catalogue.get(id);
       items[id]=await inspectIndexedFile(t);
     }
     send(200,{items});
   }catch(e){send(400,{error:String(e.message||e).slice(0,180)});}
   return;
 }
 // Verify the CURRENT bytes of the surviving folder file before rewriting
 // playlist references. No arbitrary input paths, deletion or file writes.
 if(u.pathname==='/_internal/duplicate-survivor-verify'&&req.method==='POST'){
   const send=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
   if(!secret||req.headers['x-scanner-secret']!==secret){send(403,{error:'Forbidden'});return;}
   try{
     let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Payload too large');}
     const body=JSON.parse(raw),id=body?.id,sha=body?.sha,t=catalogue.get(id);
     if(typeof id!=='string'||!/^folder-[a-f0-9]{40}$/.test(id)||typeof sha!=='string'||!/^[a-f0-9]{64}$/.test(sha)||!t)throw Error('Surviving file is not indexed');
     if(!(await verifySurvivingBytes(t,sha)))throw Error('Surviving file bytes do not match the saved SHA-256 or the file is unavailable');
     send(200,{verified:true,id});
   }catch(e){send(409,{error:String(e.message||e).slice(0,180)});}
   return;
 }
 if(u.pathname==='/_internal/music-folders/refresh'){
   if(!secret||req.headers['x-scanner-secret']!==secret){res.writeHead(403);res.end();return;}
   const send=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
   if(req.method!=='POST'){send(405,{error:'Method not allowed'});return;}
   if(scanning){send(409,{error:'Another music-folder scan is already running. Try again when it finishes.'});return;}
   try{
     let buf='';for await(const chunk of req){buf+=chunk;if(buf.length>2048)throw Error('Request too large');}
     const body=JSON.parse(buf),folder=validMusicRoot(body?.path);
     if(!folder||!activeRoots().includes(folder))throw Error('Choose a registered music folder.');
     await verifyMusicRoot(folder);
     // scan() takes the scanner lock synchronously before its first await.
     void scan(folder);
     send(202,{ok:true,started:true,path:folder});
   }catch(e){send(400,{error:String(e.message||e).slice(0,250)});}return;
 }
 if(u.pathname==='/_internal/music-folders'){
   if(!secret||req.headers['x-scanner-secret']!==secret){res.writeHead(403);res.end();return;}
   const send=(status,data)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
   if(req.method==='GET'){send(200,{runtime:'docker',defaults:baseRoots,additional:extraRoots,roots:activeRoots(),scanning,progress:getFolderProgress()});return;}
   if(!['POST','DELETE'].includes(req.method)){send(405,{error:'Method not allowed'});return;}
   let buf='';try{for await(const chunk of req){buf+=chunk;if(buf.length>2048)throw Error('Request too large');}
     const body=JSON.parse(buf),folder=req.method==='DELETE'?validMusicRoot(body.path):await verifyMusicRoot(body.path);
     if(!folder)throw Error('Invalid container music folder.');
     if(req.method==='POST'){
       if(baseRoots.includes(folder)||extraRoots.includes(folder)){send(409,{error:'This folder is already registered.'});return;}
       if(extraRoots.length>=32){send(400,{error:'Maximum 32 additional folders per instance.'});return;}
       const updated=[...extraRoots,folder];await saveMusicRoots(updated);extraRoots=updated;
       send(200,{ok:true,roots:activeRoots(),defaults:baseRoots,additional:extraRoots,scanning:true,progress:getFolderProgress()});setTimeout(()=>void scan(),20);return;
     }
     if(baseRoots.includes(folder)){send(400,{error:'The default /music folder cannot be removed here.'});return;}
     if(!extraRoots.includes(folder)){send(404,{error:'The folder is not registered.'});return;}
     const updated=extraRoots.filter(s=>s!==folder);await saveMusicRoots(updated);extraRoots=updated;
     send(200,{ok:true,roots:activeRoots(),defaults:baseRoots,additional:extraRoots,scanning,progress:getFolderProgress()});
   }catch(e){send(400,{error:String(e.message||e).slice(0,250)});}return;
 }
 if(u.pathname==='/api/local/scan'&&req.method==='POST'){res.writeHead(404);res.end();return;}
 if(u.pathname.startsWith('/audio/folder-')){
  const id=u.pathname.slice(7);let t=catalogue.get(id),effectiveId=id;
  if(!t){
   // A verified duplicate may have been deleted after an older browser or
   // playlist cached its original ID. Resolve only a server-created alias.
   try{
    const route=await fetch(worker+'/api/internal/duplicate-route?id='+encodeURIComponent(id),{headers:{'x-scanner-secret':secret},signal:AbortSignal.timeout(5000),cache:'no-store'});
    if(route.ok){const j=await route.json();effectiveId=j.id||id;t=catalogue.get(effectiveId);}
   }catch{}
   if(!t){res.writeHead(404);res.end();return;}
  }
  try{
   const check=await fetch(worker+'/api/internal/delist/check?id='+encodeURIComponent(effectiveId),{headers:{'x-scanner-secret':secret},signal:AbortSignal.timeout(5000),cache:'no-store'});
   if(!check.ok || !(await check.json()).allowed){res.writeHead(451,{'cache-control':'no-store'});res.end('Unavailable on this WASP server');return;}
  }catch{res.writeHead(503);res.end('Playback policy unavailable');return;}
  streamFile(req,res,t);return;
 }
 if(u.pathname==='/art/track'&&u.searchParams.get('id')?.startsWith('folder-')){
  const cover=await ensureFolderCover(catalogue.get(u.searchParams.get('id')));
  if(cover){res.writeHead(200,{'content-type':cover.type,'cache-control':'public, max-age=3600'});
    res.end(req.method==='HEAD'?undefined:cover.data);return;}
  // If the file has no embedded cover, let the Worker try its online search.
 }
 if((u.pathname==='/art/album'||u.pathname==='/art/artist')&&['GET','HEAD'].includes(req.method)){
  await serveFolderArtFallback(req,res,u);return;
 }
 try { if (await peerRelay.handle(req,res)) return; }
 catch (error) { console.error('Peer relay error',error.message); if(!res.headersSent)res.writeHead(502);res.end();return; }
 // Wrangler HTML, audio and assets must be streamed without decompression.
 proxyToWorker(req,res);
});
server.listen(port,'127.0.0.1',()=>console.log('RiffVault gateway listening on',port));
setTimeout(scan,7000);setInterval(scan,scanInterval);

setInterval(pollHashRequest,12000);setTimeout(pollHashRequest,16000);
