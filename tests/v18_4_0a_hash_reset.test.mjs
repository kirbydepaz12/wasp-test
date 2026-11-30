import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFile} from 'node:fs/promises';
import worker from '../src/index.js';

function fixture(){
 const sqlite=new DatabaseSync(':memory:');
 class Q{constructor(sql,args=[]){this.sql=sql;this.args=args;}bind(...args){return new Q(this.sql,args);}async first(){return sqlite.prepare(this.sql).get(...this.args)||null;}async all(){return {results:sqlite.prepare(this.sql).all(...this.args)};}async run(){const r=sqlite.prepare(this.sql).run(...this.args);return {meta:{changes:r.changes}};}}
 const DB={prepare:sql=>new Q(sql),batch:async statements=>{sqlite.exec('BEGIN');try{const result=[];for(const q of statements)result.push(await q.run());sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 const removed=[];const env={DB,SCANNER_SECRET:'shhh',WASP_RUNTIME:'docker',MUSIC:{delete:async id=>removed.push(id),get:async()=>null,list:async()=>({objects:[],truncated:false})},ASSETS:{fetch:async()=>new Response('not found',{status:404})}};
 const ctx={waitUntil:p=>Promise.resolve(p).catch(()=>{})};
 const call=async(path,method='GET',data,headers={})=>{
  const init={method,headers};if(data!==undefined){init.body=JSON.stringify(data);init.headers={...headers,'content-type':'application/json'};}
  const r=await worker.fetch(new Request('http://wasp.test'+path,init),env,ctx);
  return {status:r.status,data:await r.json().catch(()=>null)};
 };
 return {sqlite,env,call,removed};
}

test('duplicate scan reset is admin-only and never removes music, catalog entries, or playlist records',async()=>{
 const f=fixture(),{sqlite,call,removed}=f;
 const oldFetch=globalThis.fetch;
 try{
  assert.equal((await call('/api/tracks')).status,200);
  const adminToken='admin-hash-clear',digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(adminToken)))).map(x=>x.toString(16).padStart(2,'0')).join('');
  sqlite.prepare('INSERT INTO sessions(token,expires,role) VALUES(?,?,?)').run(digest,Date.now()+60000,'admin');
  const auth={cookie:'sid='+adminToken};
  const trackId='folder-'+'a'.repeat(40),hash='0'.repeat(64);
  sqlite.prepare('INSERT INTO tracks(id,title,artist,album,created_at,size) VALUES(?,?,?,?,?,?)').run(trackId,'Keeper','Artist','',1,16);
  sqlite.prepare('INSERT INTO playlists(id,name,created_at) VALUES(?,?,?)').run('p1','Important',1);
  assert.equal((await call('/api/internal/fingerprint-index','POST',{items:[{id:trackId,sha256:hash,size:16,mtime:111,path:'/music/keeper.mp3'}],status:{state:'error',total:4913,scanned:0,changed:0,error:'Unable to clear stale file fingerprints: 400'}},{'x-scanner-secret':'shhh'})).status,200);
  sqlite.prepare("INSERT INTO settings(key,value) VALUES('hash_scan_request','old-request')").run();
  assert.equal((await call('/api/admin/hash-scan/clear','POST',{},{})).status,403);
  assert.equal((await call('/api/internal/fingerprint-clear','POST',{},{})).status,403);
  globalThis.fetch=async(url,init)=>{
   assert.equal(String(url),'http://127.0.0.1:8788/_internal/hash-scan-clear');
   assert.equal(init.headers['x-scanner-secret'],'shhh');
   return new Response(JSON.stringify({error:'SHA-256 scan is running.'}),{status:409,headers:{'content-type':'application/json'}});
  };
  assert.equal((await call('/api/admin/hash-scan/clear','POST',{},auth)).status,409);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM file_fingerprints').get().n,1,'busy clear must not delete metadata');
  globalThis.fetch=async(url,init)=>{
   assert.equal(String(url),'http://127.0.0.1:8788/_internal/hash-scan-clear');
   const response=await call('/api/internal/fingerprint-clear','POST',{}, {'x-scanner-secret':init.headers['x-scanner-secret']});
   return new Response(JSON.stringify(response.data),{status:response.status,headers:{'content-type':'application/json'}});
  };
  const cleared=await call('/api/admin/hash-scan/clear','POST',{},auth);
  assert.equal(cleared.status,200,JSON.stringify(cleared));assert.equal(cleared.data.removed,1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM file_fingerprints').get().n,0);
  assert.equal(sqlite.prepare("SELECT value FROM settings WHERE key='hash_scan_request'").get().value,'');
  assert.equal(JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key='fingerprint_status'").get().value).state,'cleared');
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM tracks').get().n,1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM playlists').get().n,1);
  assert.deepEqual(removed,[]);
  assert.equal((await call('/api/admin/hash-scan','POST',{},auth)).status,200,'fresh scan can be queued');
  assert.equal(JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key='fingerprint_status'").get().value).state,'queued');
 }finally{globalThis.fetch=oldFetch;sqlite.close();}
});

test('gateway scan cleanup matches Worker prune limits and rejects clearing while a scan hashes',async()=>{
 const gateway=await readFile(new URL('../docker/gateway.mjs',import.meta.url),'utf8');
 const html=await readFile(new URL('../public/admin.html',import.meta.url),'utf8');
 const js=await readFile(new URL('../public/admin.js',import.meta.url),'utf8');
 assert.match(gateway,/missing\.slice\(i,i\+8\)/);
 assert.match(gateway,/if\(hashInProgress\|\|hashClearing\).*?respond\(409/s);
 assert.match(gateway,/finally\{hashClearing=false;\}/);
 assert.match(html,/id="hashScanClear"/);
 assert.match(js,/post\('\/api\/admin\/hash-scan\/clear'/);
});
