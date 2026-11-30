// WASP v18.4 — outbound-only optional request delivery to a trusted local DMX.
// DMX-WASP must later implement POST /api/wasp/requests/push. A 404 is NOT success.
// Only music-request metadata crosses this boundary; never passwords, voter IPs,
// cookies, music files, or personal subscriber details.
import {ensureHiveRequests,hiveRequestsForDisplay} from './hive-requests.js';
const result=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const maxLength=(v,n)=>String(v??'').trim().slice(0,n);
const set=async(db,key,value)=>db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(key,value).run();
const get=async(db,key)=>(await db.prepare('SELECT value FROM settings WHERE key=?').bind(key).first())?.value||'';
const validLanIp=host=>{
 const bytes=host.split('.').map(Number);
 return bytes.length===4&&bytes.every((v,i)=>Number.isInteger(v)&&v>=0&&v<256&&String(v)===host.split('.')[i])&&
  (bytes[0]===10||bytes[0]===127||(bytes[0]===192&&bytes[1]===168)||(bytes[0]===172&&bytes[1]>=16&&bytes[1]<=31)||(bytes[0]===100&&bytes[1]>=64&&bytes[1]<=127));
};
export function normalizeDmxTarget(raw){
 const value=String(raw||'').trim();if(!value)return '';
 let u;try{u=new URL(value);}catch{throw Error('Enter a valid LAN URL with http:// and port 6596.');}
 if(!['http:','https:'].includes(u.protocol)||!validLanIp(u.hostname)||!u.port||!['6595','6596'].includes(u.port)||
    u.username||u.password||u.search||u.hash||(u.pathname&&u.pathname!=='/'))
   throw Error('Use a trusted numeric private LAN address, such as http://192.168.1.38:6596 (port 6595 or 6596 only).');
 return u.origin;
}
export async function ensureDmxPush(db){
 await db.prepare(`CREATE TABLE IF NOT EXISTS dmx_push_delivery (
  origin_id TEXT NOT NULL, request_id TEXT NOT NULL, pushed_at INTEGER NOT NULL,
  PRIMARY KEY(origin_id,request_id))`).run();
}
export async function dmxPushStatus(env){
 await ensureDmxPush(env.DB);const db=env.DB;
 return {endpoint:await get(db,'dmx_push_endpoint'),enabled:(await get(db,'dmx_push_enabled'))==='1',
  lastError:await get(db,'dmx_push_error'),lastAttempt:Number(await get(db,'dmx_push_last_attempt'))||0,
  lastSuccess:Number(await get(db,'dmx_push_last_success'))||0,
  delivered:Number((await db.prepare('SELECT COUNT(*) AS n FROM dmx_push_delivery').first())?.n)||0,
  supported:env.WASP_RUNTIME==='docker'};
}
export async function configureDmxPush(env,body){
 if(env.WASP_RUNTIME!=='docker')throw Error('Local DMX push is available only on Docker.');
 const endpoint=normalizeDmxTarget(body?.endpoint);
 if(body?.enabled&&!endpoint)throw Error('Add your DMX-WASP LAN address first.');
 await set(env.DB,'dmx_push_endpoint',endpoint);
 await set(env.DB,'dmx_push_enabled',body?.enabled?'1':'0');
 await set(env.DB,'dmx_push_error','');
 return dmxPushStatus(env);
}
export function payloadForDmx(local,remote,origin){
 const clip=r=>({origin_id:maxLength(r.origin_id||(r.remote?String(r.id||'').split('|')[0]:origin),90),request_id:maxLength(r.request_id||(r.remote?String(r.id||'').split('|').slice(1).join('|'):r.id),110),
  kind:r.kind,title:maxLength(r.title,160),artist:maxLength(r.artist,160),album:maxLength(r.album,160),
  url:maxLength(r.url,700),created_at:Number(r.created_at)||0,status:'active'});
 return [...local,...remote].filter(r=>['song','album','artist'].includes(r.kind)&&r.status!=='done'&&r.status!=='cancelled').map(clip);
}
export async function pushPendingDmx(env,{force=false,fetcher=fetch}={}){
 if(env.WASP_RUNTIME!=='docker'||!env.SCANNER_SECRET)return {skipped:true,reason:'Docker only'};
 const db=env.DB;await ensureDmxPush(db);
 const endpoint=await get(db,'dmx_push_endpoint'),enabled=(await get(db,'dmx_push_enabled'))==='1';
 if(!enabled||!endpoint)return {skipped:true,reason:'DMX push disabled'};
 const now=Date.now(),prior=Number(await get(db,'dmx_push_last_attempt'))||0;
 if(!force&&now-prior<60_000)return {skipped:true,reason:'Push cooldown'};
 await set(db,'dmx_push_last_attempt',String(now));
 await ensureHiveRequests(env);
 const origin=await get(db,'telemetry_instance_id');
 const local=(await db.prepare("SELECT id,kind,title,artist,album,url,created_at FROM requests WHERE status='active' AND kind IN ('song','album','artist') ORDER BY created_at ASC LIMIT 500").all()).results||[];
 const remote=await hiveRequestsForDisplay(env,{admin:true});
 const payload=payloadForDmx(local,remote,origin).filter(r=>r.origin_id&&r.request_id);
 const pending=[];
 for(const event of payload){
  const found=await db.prepare('SELECT 1 FROM dmx_push_delivery WHERE origin_id=? AND request_id=?').bind(event.origin_id,event.request_id).first();
  if(!found)pending.push(event);
  if(pending.length===20)break;
 }
 if(!pending.length){await set(db,'dmx_push_error','');return {ok:true,pending:0,delivered:0};}
 try{
  // Worker uses the authenticated loopback gateway; it cannot be tricked into
  // arbitrary public URLs by a browser. Gateway independently checks IP/port.
  const response=await fetcher('http://127.0.0.1:8788/_internal/dmx-push',{
   method:'POST',headers:{'x-scanner-secret':env.SCANNER_SECRET,'content-type':'application/json'},
   body:JSON.stringify({target:endpoint,events:pending}),signal:AbortSignal.timeout(13000)});
  const reply=await response.json().catch(()=>({}));
  if(!response.ok||reply.ok!==true||!Array.isArray(reply.accepted))throw Error(reply.error||`DMX receiver unavailable (HTTP ${response.status}). It must support /api/wasp/requests/push.`);
  const accepted=new Set(reply.accepted.map(x=>String(x)));
  const delivered=pending.filter(x=>accepted.has(x.origin_id+':'+x.request_id));
  if(delivered.length){await db.batch(delivered.map(x=>db.prepare('INSERT OR IGNORE INTO dmx_push_delivery(origin_id,request_id,pushed_at) VALUES(?,?,?)').bind(x.origin_id,x.request_id,now)));}
  if(delivered.length!==pending.length)throw Error(`Receiver acknowledged ${delivered.length} of ${pending.length} requests; remaining items will retry.`);
  await set(db,'dmx_push_last_success',String(now));await set(db,'dmx_push_error','');
  return {ok:true,delivered:delivered.length,pending:Math.max(0,payload.length-delivered.length)};
 }catch(e){const error=maxLength(e.message,220);await set(db,'dmx_push_error',error);return {ok:false,error,pending:pending.length};}
}
export async function dmxAdminApi(req,env,path){
 if(path==='/api/admin/dmx'&&req.method==='GET')return result(await dmxPushStatus(env));
 if(path==='/api/admin/dmx'&&req.method==='POST'){
  const body=await req.json().catch(()=>null);
  try{return result(await configureDmxPush(env,body));}catch(e){return result({error:e.message},400);}
 }
 if(path==='/api/admin/dmx/push'&&req.method==='POST'){
  const report=await pushPendingDmx(env,{force:true});return result(report,report.ok||report.skipped?200:502);
 }
 return result({error:'Not found'},404);
}
