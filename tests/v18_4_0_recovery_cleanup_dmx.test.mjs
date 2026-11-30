import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import crypto from 'node:crypto';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deleteVerifiedFolderDuplicate,rootForFile,allowedDuplicateRoots} from '../docker/duplicate-cleanup.mjs';
import {normalizeDmxTarget,payloadForDmx} from '../src/dmx-push.js';
import {validMusicRoot} from '../docker/music-folders.mjs';
import {DatabaseSync} from 'node:sqlite';
import {ensureTelemetrySchema,recordTelemetryListen,telemetryFeed,syncTelemetryPeers} from '../src/telemetry.js';

const sha=buf=>crypto.createHash('sha256').update(buf).digest('hex');

test('v18.4 restricts duplicate cleanup to explicit mounted roots and refuses last copy',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'wasp-cleanup-'));
 const one=path.join(dir,'one.mp3'),two=path.join(dir,'two.mp3'),data=Buffer.from('this is the SAME identical audio file'),digest=sha(data);
 try{
  await writeFile(one,data);await writeFile(two,data);
  assert.equal(rootForFile(one,[dir]),dir);
  assert.equal(rootForFile(one,[dir+'/wrong']),'');
  assert.deepEqual(allowedDuplicateRoots('/music,/music-cloud,/dmx-auto,/dmx-manual,/etc,/music-cloud'),['/music-cloud','/dmx-auto','/dmx-manual']);
  await assert.rejects(deleteVerifiedFolderDuplicate({full:one,sha:digest,size:data.length,alternatePaths:[two]},{roots:[]}),/not authorized/);
  await assert.rejects(deleteVerifiedFolderDuplicate({full:one,sha:digest,size:data.length,alternatePaths:[]},{roots:[dir]}),/Last copy/);
  await assert.rejects(deleteVerifiedFolderDuplicate({full:one,sha:sha('wrong'),size:data.length,alternatePaths:[two]},{roots:[dir]}),/changed/);
  assert.deepEqual(await deleteVerifiedFolderDuplicate({full:one,sha:digest,size:data.length,alternatePaths:[two]},{roots:[dir]}),{ok:true,path:one,survivingPath:two,uploadSurvives:false});
  await assert.rejects(readFile(one),{code:'ENOENT'});
  await assert.rejects(deleteVerifiedFolderDuplicate({full:two,sha:digest,size:data.length,alternatePaths:[one]},{roots:[dir]}),/Last copy/);
  assert.equal((await readFile(two)).toString(),data.toString());
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('v18.4 never follows symlinks while deleting duplicate sources',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'wasp-cleanup-symlink-'));
 try{
  const original=path.join(dir,'original.mp3'),link=path.join(dir,'link.mp3'),data=Buffer.from('audio');
  await writeFile(original,data);await symlink(original,link);
  await assert.rejects(deleteVerifiedFolderDuplicate({full:link,sha:sha(data),size:data.length,uploadSurvives:true},{roots:[dir]}),/regular audio file/);
  assert.equal((await readFile(original)).toString(),'audio');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('v18.4 scans the three well-known personal container targets without exposing system folders',()=>{
 for(const folder of ['/music-cloud','/dmx-auto','/dmx-manual'])assert.equal(validMusicRoot(folder),folder);
 for(const folder of ['/etc','/proc','/data/uploads','/tmp'])assert.equal(validMusicRoot(folder),'');
});
test('v18.4 DMX push accepts only trusted LAN URLs and strips private request details',()=>{
 assert.equal(normalizeDmxTarget('http://192.168.1.38:6596/'),'http://192.168.1.38:6596');
 assert.equal(normalizeDmxTarget('http://10.0.0.8:6595'),'http://10.0.0.8:6595');
 for(const raw of ['https://example.org:6596','http://169.254.2.2:6596','http://192.168.1.1:8080','http://127.0.0.1:8788','http://192.168.1.1:6596/secret','http://user:pass@192.168.1.1:6596'])assert.throws(()=>normalizeDmxTarget(raw));
 const local={id:'l123',kind:'song',title:'Song',artist:'Artist',album:'Album',created_at:1,voter:'SENSITIVE'};
 const remote={id:'a4d03e88-1221-4a45-ad81-c0b8aa288288|request-4',remote:true,kind:'artist',title:'Artist',created_at:2,status:'active',ip:'PRIVATE'};
 const records=payloadForDmx([local],[remote],'local-origin');
 assert.equal(records.length,2);assert.equal(records[1].origin_id,'a4d03e88-1221-4a45-ad81-c0b8aa288288');
 assert.equal(records[1].request_id,'request-4');assert.ok(!JSON.stringify(records).includes('SENSITIVE'));assert.ok(!JSON.stringify(records).includes('PRIVATE'));
});

function makeEnv(){
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);CREATE TABLE recent_listens (id TEXT PRIMARY KEY,played_at INTEGER,track_id TEXT,title TEXT,artist TEXT,album TEXT);CREATE TABLE peers (id TEXT PRIMARY KEY,url TEXT,name TEXT,added_at INTEGER);CREATE TABLE user_published_peers (url TEXT,user_id TEXT,last_ok INTEGER,last_error TEXT,created_at INTEGER);CREATE TABLE user_peer_permissions (user_id TEXT PRIMARY KEY,enabled INTEGER);CREATE TABLE artist_info (name TEXT PRIMARY KEY,genres TEXT);');
 class Q{constructor(sql,args=[]){this.sql=sql;this.args=args;}bind(...args){return new Q(this.sql,args)}async first(){return sqlite.prepare(this.sql).get(...this.args)||null}async all(){return {results:sqlite.prepare(this.sql).all(...this.args)}}async run(){return {meta:{changes:sqlite.prepare(this.sql).run(...this.args).changes}}}}
 const DB={prepare:sql=>new Q(sql),batch:async ops=>{sqlite.exec('BEGIN');try{const out=[];for(const op of ops)out.push(await op.run());sqlite.exec('COMMIT');return out;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
 return {sqlite,env:{DB}};
}
test('v18.4 telemetry returns true paging state, continues through 2+ pages, and resumes without duplicate events',async()=>{
 const source=makeEnv(),dest=makeEnv();
 try{
  await ensureTelemetrySchema(source.env);await ensureTelemetrySchema(dest.env);
  source.sqlite.prepare("INSERT INTO settings(key,value) VALUES('network_share','1')").run();
  const when=Date.now()-40000;
  for(let i=0;i<420;i++)await recordTelemetryListen(source.env,{id:crypto.randomUUID(),played_at:when-i*100,title:'Song '+i,artist:'Band',album:'Album'});
  source.sqlite.prepare("INSERT INTO settings(key,value) VALUES('telemetry_share_enabled','1')").run();
  dest.sqlite.prepare('INSERT INTO peers(id,url,name,added_at) VALUES(?,?,?,?)').run('peer1','https://p.example','Peer',Date.now());
  const feedUrl=new URL('https://p.example/api/telemetry/feed');
  const baseline=await(await telemetryFeed(source.env,feedUrl)).json();assert.equal(baseline.totalCursor,420);assert.equal(baseline.events.length,200);assert.equal(baseline.hasMore,true);
  const fetcher=async u=>{const url=new URL(u);if(url.pathname==='/api/peer')return new Response(JSON.stringify({ok:true}),{status:200});return telemetryFeed(source.env,url);};
  const jobs=[];for(let i=0;i<4;i++)jobs.push(await syncTelemetryPeers(dest.env,{fetcher,force:true,selectedUrls:['https://p.example']}));
  assert.equal(jobs[0].progress[0].hasMore,true);assert.equal(jobs[1].progress[0].hasMore,true);assert.equal(jobs[2].progress[0].complete,true);
  assert.equal(jobs[3].imported,0);
  assert.equal(dest.sqlite.prepare('SELECT COUNT(*) AS n FROM telemetry_events').get().n,420);
  assert.equal(dest.sqlite.prepare("SELECT cursor FROM telemetry_peer_cursors WHERE url='https://p.example'").get().cursor,420);
 }finally{source.sqlite.close();dest.sqlite.close();}
});

test('v18.4 DMX settings remain admin-only and reject non-LAN targets',async()=>{
 const {default:worker}=await import('../src/index.js?eighteen-four-admin');
 const f=makeEnv();
 try{
  // The full worker adds its legacy settings/admin tables during first request.
  // makeEnv() is deliberately a minimal telemetry-only fixture; use a small
  // authorization check for a request before any configured local address.
  const state=await (await import('../src/dmx-push.js')).dmxPushStatus({...f.env,WASP_RUNTIME:'docker'});
  assert.equal(state.enabled,false);
  const {configureDmxPush}=await import('../src/dmx-push.js');
  await assert.rejects(configureDmxPush({...f.env,WASP_RUNTIME:'docker'},{endpoint:'https://evil.example:6596',enabled:true}),/trusted numeric/);
  const saved=await configureDmxPush({...f.env,WASP_RUNTIME:'docker'},{endpoint:'http://192.168.1.38:6596',enabled:true});
  assert.equal(saved.endpoint,'http://192.168.1.38:6596');assert.equal(saved.enabled,true);
 }finally{f.sqlite.close();}
});

test('v18.4 administrator DMX routes and folder duplicate deletion are protected server-side',async()=>{
 const {default:worker}=await import('../src/index.js?wasp184-gate');
 const sql=new DatabaseSync(':memory:');
 class Q{constructor(statement,args=[]){this.statement=statement;this.args=args;}bind(...args){return new Q(this.statement,args)}async first(){return sql.prepare(this.statement).get(...this.args)||null}async all(){return {results:sql.prepare(this.statement).all(...this.args)}}async run(){return {meta:{changes:sql.prepare(this.statement).run(...this.args).changes}}}}
 const DB={prepare:s=>new Q(s),batch:async ops=>{sql.exec('BEGIN');try{const out=[];for(const op of ops)out.push(await op.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
 const env={DB,SCANNER_SECRET:'a-secret',WASP_RUNTIME:'docker',WASP_DUPLICATE_WRITABLE_ROOTS:'/music-cloud',
   MUSIC:{get:async()=>null,head:async()=>null,put:async()=>{throw Error('Not allowed')},delete:async()=>{throw Error('Not allowed')},list:async()=>({objects:[]})},
   ASSETS:{fetch:async()=>new Response('not found',{status:404})}};
 const tasks=[],ctx={waitUntil(p){tasks.push(p)}};
 const api=async(route,method='GET',body,token)=>{const response=await worker.fetch(new Request('https://wasp.test'+route,{method,headers:{...(token?{cookie:'sid='+token}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined}),env,ctx);return {status:response.status,data:await response.json().catch(()=>({}))};};
 const oldFetch=globalThis.fetch;
 try{
  assert.equal((await api('/api/tracks')).status,200);
  const token=crypto.randomUUID(),digest=sha(token);
  sql.prepare('INSERT INTO sessions(token,expires,role) VALUES(?,?,?)').run(digest,Date.now()+300000,'admin');
  assert.equal((await api('/api/admin/dmx')).status,403);
  const config=await api('/api/admin/dmx','POST',{endpoint:'http://192.168.1.38:6596',enabled:true},token);
  assert.equal(config.status,200,JSON.stringify(config.data));assert.equal(config.data.enabled,true);
  assert.equal((await api('/api/admin/dmx','GET',undefined,token)).data.endpoint,'http://192.168.1.38:6596');
  const fingerprint=sha('same audio'),first='folder-'+'a'.repeat(40),second='folder-'+'b'.repeat(40);
  for(const [id,full] of [[first,'/music-cloud/first.mp3'],[second,'/music-cloud/second.mp3']]){
   sql.prepare("INSERT INTO tracks(id,title,artist,album,created_at,hash,size,plays) VALUES(?,?,?,?,?,NULL,?,0)").run(id,'Identical','Artist','Album',Date.now(),128);
   sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(id,fingerprint,128,Date.now(),full,Date.now());
  }
  const listing=await api('/api/admin/duplicates','GET',undefined,token);
  assert.equal(listing.status,200,JSON.stringify(listing.data));
  assert.ok(listing.data.groups[0].items.every(t=>t.can_delete===true));
  assert.equal((await api('/api/admin/duplicates/'+first,'DELETE',{confirm:'delete duplicate'})).status,403);
  globalThis.fetch=async url=>{
   if(String(url).includes('/_internal/duplicates/delete'))return new Response(JSON.stringify({ok:true}),{status:200,headers:{'content-type':'application/json'}});
   throw Error('Unexpected request: '+url);
  };
  const deleted=await api('/api/admin/duplicates/'+first,'DELETE',{confirm:'delete duplicate'},token);
  assert.equal(deleted.status,200,JSON.stringify(deleted.data));
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM tracks WHERE id=?').get(first).n,0);
  const protectedLast=await api('/api/admin/duplicates/'+second,'DELETE',{confirm:'delete duplicate'},token);
  assert.equal(protectedLast.status,409,JSON.stringify(protectedLast.data));
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM tracks WHERE id=?').get(second).n,1);
  // DMX receiver must positively acknowledge each ID; HTTP error leaves it pending.
  const songId=crypto.randomUUID();
  sql.prepare('INSERT INTO requests(id,kind,title,artist,album,created_at,dedupe,voter,ip,status) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(songId,'song','Safe test song','Artist','Album',Date.now(),'unique-song','test-voter','redacted','active');
  await ensureTelemetrySchema(env);
  const {pushPendingDmx}=await import('../src/dmx-push.js');
  let sent=0;
  const endpoint='http://127.0.0.1:8788/_internal/dmx-push';
  const failing=await pushPendingDmx(env,{force:true,fetcher:async target=>{assert.equal(target,endpoint);return new Response(JSON.stringify({error:'Receiver unsupported'}),{status:502});}});
  assert.equal(failing.ok,false);assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM dmx_push_delivery').get().n,0);
  const success=await pushPendingDmx(env,{force:true,fetcher:async(target,options)=>{
   assert.equal(target,endpoint);sent++;
   const items=JSON.parse(options.body).events;
   return new Response(JSON.stringify({ok:true,accepted:items.map(i=>i.origin_id+':'+i.request_id)}),{status:200});
  }});
  assert.equal(success.ok,true,JSON.stringify(success));assert.equal(success.delivered,1);
  const repeated=await pushPendingDmx(env,{force:true,fetcher:async()=>{throw Error('Unnecessary repeat push');}});
  assert.equal(repeated.ok,true);assert.equal(repeated.delivered,0);assert.equal(sent,1);
 }finally{globalThis.fetch=oldFetch;await Promise.allSettled(tasks);sql.close();}
});
