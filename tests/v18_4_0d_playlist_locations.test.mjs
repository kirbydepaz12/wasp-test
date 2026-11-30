import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {inspectIndexedFile,verifySurvivingBytes} from '../docker/track-source-inspection.mjs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../src/index.js';

function fixture(){
  const sql=new DatabaseSync(':memory:');
  class Q{constructor(s,a=[]){this.s=s;this.a=a}bind(...a){return new Q(this.s,a)}async first(){return sql.prepare(this.s).get(...this.a)||null}async all(){return {results:sql.prepare(this.s).all(...this.a)}}async run(){return {meta:{changes:sql.prepare(this.s).run(...this.a).changes}}}}
  const DB={prepare:s=>new Q(s),batch:async commands=>{sql.exec('BEGIN');try{const out=[];for(const item of commands)out.push(await item.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={DB,SCANNER_SECRET:'testing-secret',WASP_RUNTIME:'docker',MUSIC:{get:async()=>null,head:async()=>null,put:async()=>{},delete:async()=>{},list:async()=>({objects:[]})},ASSETS:{fetch:async()=>new Response('missing',{status:404})}};
  const call=async(method,path,body,token='')=>{const r=await worker.fetch(new Request('https://wasp.test'+path,{method,headers:{...(token?{cookie:'sid='+token}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined}),env,{waitUntil:()=>{}});return {status:r.status,body:await r.json().catch(()=>null)}};
  return {sql,env,call};
}
async function session(f,role,userId){const token=crypto.randomUUID(),hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)))].map(x=>x.toString(16).padStart(2,'0')).join('');f.sql.prepare('INSERT INTO sessions(token,expires,role,user_id) VALUES(?,?,?,?)').run(hash,Date.now()+9999999,role,userId||null);return token;}
const folderA='folder-'+'a'.repeat(40),folderB='folder-'+'b'.repeat(40),hash='c'.repeat(64);
async function init(f){await f.call('GET','/api/tracks');}
function addTrack(f,id,title='The Song'){f.sql.prepare("INSERT INTO tracks(id,title,artist,album,created_at,plays) VALUES(?,?,?,?,?,0)").run(id,title,'Some Artist','Album',Date.now());}
function addUser(f,id){f.sql.prepare('INSERT INTO user_accounts(id,username,salt,hash,created_at) VALUES(?,?,?,?,?)').run(id,id,'aa','bb',Date.now());}
function addList(f,id,user){f.sql.prepare('INSERT INTO user_playlists(id,user_id,name,created_at) VALUES(?,?,?,?)').run(id,user,'My playlist',Date.now());}
function withGateway(available={},verified=true){const before=globalThis.fetch;globalThis.fetch=async(input,opts={})=>{
  const url=String(input);
  if(url==='http://127.0.0.1:8788/_internal/track-availability'){
    assert.equal(opts.headers['x-scanner-secret'],'testing-secret');
    const ids=JSON.parse(opts.body).ids;
    return Response.json({items:Object.fromEntries(ids.map(id=>[id,{available:!!available[id],status:available[id]?'available':'not-indexed',...(available[id]?{path:'/music/survivor.mp3'}:{})}]))});
  }
  if(url==='http://127.0.0.1:8788/_internal/duplicate-survivor-verify'){
    assert.equal(JSON.parse(opts.body).sha,hash);
    return Response.json({verified},{status:verified?200:409});
  }
  return Response.json({error:'Not part of this fixture'},{status:404});
};return ()=>{globalThis.fetch=before};}

test('private playlist endpoint reads only owner links; detail and peer-track API are per-playlist',async()=>{
 const f=fixture();try{await init(f);addUser(f,'u1');addUser(f,'u2');addList(f,'p1','u1');addList(f,'p2','u2');addTrack(f,folderA);addTrack(f,folderB);f.sql.prepare('INSERT INTO user_playlist_tracks VALUES(?,?,?)').run('p1',folderA,1);f.sql.prepare('INSERT INTO user_playlist_tracks VALUES(?,?,?)').run('p2',folderB,2);
 const auth=await session(f,'user','u1');
 const all=await f.call('GET','/api/user/playlists',undefined,auth);assert.equal(all.status,200);assert.equal(all.body.length,1);assert.deepEqual(all.body[0].tracks,[folderA]);
 const one=await f.call('GET','/api/user/playlists/p1',undefined,auth);assert.equal(one.status,200);assert.deepEqual(one.body.tracks,[folderA]);
 assert.equal((await f.call('GET','/api/user/playlists/p2',undefined,auth)).status,404);
 assert.deepEqual((await f.call('GET','/api/user/peer-tracks?playlist_id=p2',undefined,auth)).body,[]);
 assert.equal((await f.call('GET','/api/user/playlists/p1')).status,401);
 }finally{f.sql.close();}
});

test('administrator location details show duplicate paths, availability, owner-only access and saved hash',async()=>{
 const f=fixture();try{await init(f);addTrack(f,folderA);addTrack(f,folderB);f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(folderA,hash,20,1,'/music/missing.mp3',Date.now());f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(folderB,hash,20,1,'/music/survivor.mp3',Date.now());
 const adm=await session(f,'admin');const user=await session(f,'user','u1');
 const restore=withGateway({[folderA]:false,[folderB]:true});try{
 assert.equal((await f.call('GET',`/api/admin/tracks/${folderA}/locations`)).status,403);
 assert.equal((await f.call('GET',`/api/admin/tracks/${folderA}/locations`,undefined,user)).status,403);
 const result=await f.call('GET',`/api/admin/tracks/${folderA}/locations`,undefined,adm);
 assert.equal(result.status,200);assert.equal(result.body.copies.length,2);assert.equal(result.body.sha256,hash);
 assert.equal(result.body.copies.find(x=>x.id===folderA).availability,'missing');assert.equal(result.body.copies.find(x=>x.id===folderA).path,'/music/missing.mp3');
 assert.equal(result.body.copies.find(x=>x.id===folderB).availability,'available');
 }finally{restore();}
 }finally{f.sql.close();}
});

test('explicit repair uses verified exact-byte survivor, updates both playlist link types, keeps tracks and play data',async()=>{
 const f=fixture();try{await init(f);addUser(f,'owner');addList(f,'p1','owner');addTrack(f,folderA);addTrack(f,folderB);f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(folderA,hash,20,1,'/music/missing.mp3',Date.now());f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(folderB,hash,20,1,'/music/survivor.mp3',Date.now());
 f.sql.prepare('INSERT INTO user_playlist_tracks VALUES(?,?,?)').run('p1',folderA,100);f.sql.prepare('INSERT INTO playlists(id,name,created_at) VALUES(?,?,?)').run('official','official',1);f.sql.prepare('INSERT INTO playlist_tracks VALUES(?,?,?)').run('official',folderA,100);
 const adm=await session(f,'admin'),body={replace_with:folderB,confirm:'repair playlist references'};
 const restore=withGateway({[folderA]:false,[folderB]:true});try{
 assert.equal((await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,body)).status,403);
 assert.equal((await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,{replace_with:folderB,confirm:'bad'},adm)).status,400);
 const result=await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,body,adm);
 assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.repaired,2);
 assert.equal(f.sql.prepare('SELECT track_id FROM user_playlist_tracks WHERE playlist_id=?').get('p1').track_id,folderB);
 assert.equal(f.sql.prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id=?').get('official').track_id,folderB);
 assert.ok(f.sql.prepare('SELECT id FROM tracks WHERE id=?').get(folderA),'old record is retained');
 assert.equal((await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,body,adm)).body.repaired,0,'idempotent');
 }finally{restore();}
 }finally{f.sql.close();}
});

test('repair refuses unverifiable survivor or a still-available source',async()=>{
 const f=fixture();try{await init(f);addTrack(f,folderA);addTrack(f,folderB);for(const id of [folderA,folderB])f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)').run(id,hash,20,1,'/music/file.mp3',Date.now());
 const adm=await session(f,'admin');const body={replace_with:folderB,confirm:'repair playlist references'};
 let restore=withGateway({[folderA]:true,[folderB]:true});try{assert.equal((await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,body,adm)).status,409);}finally{restore();}
 restore=withGateway({[folderA]:false,[folderB]:true},false);try{assert.equal((await f.call('POST',`/api/admin/tracks/${folderA}/repair-refs`,body,adm)).status,409);}finally{restore();}
 }finally{f.sql.close();}
});

test('new user Spotify recreations choose an available local folder song, fall back to peer, upgrade old draft peer slots',async()=>{
 const f=fixture();try{await init(f);addUser(f,'owner');addList(f,'p1','owner');addTrack(f,folderA);addTrack(f,folderB);
 f.sql.prepare('INSERT INTO peers(id,url,added_at,last_ok,last_error) VALUES(?,?,?,?,NULL)').run('peer1','https://trusted.example',Date.now(),Date.now());
 f.sql.prepare("INSERT INTO peer_catalogue_chunks(peer_id,kind,shard,body) VALUES(?,?,?,?)").run('peer1','tracks',0,JSON.stringify([{id:'remote1',title:'The Song',artist:'Some Artist',album:'Album'}]));
 // Creating/import schema is intentionally private (not admin-only).
 const adm=await session(f,'user','owner');await f.call('GET','/api/user/spotify-imports',undefined,adm);
 const now=Date.now();f.sql.prepare('INSERT INTO spotify_user_imports(id,user_id,playlist_id,spotify_url,cover_url,tracks_json,total,partial,missing,updated_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('imp1','owner','p1','https://open.spotify.com/playlist/ABCDEFGHIJKLMNOPQRSTUV','','[{"t":"The Song","a":"Some Artist"}]',1,0,1,now,now);
 // First, no playable local file: select peer. Refresher tries Spotify and
 // peer network but those failures don't affect its cached matching.
 let restore=withGateway({[folderA]:false,[folderB]:false});try{
 const first=await f.call('POST','/api/user/spotify-imports/imp1/refresh',{},adm);
 assert.equal(first.status,200,JSON.stringify(first.body));assert.equal(first.body.local,0);assert.equal(first.body.peer,1);
 const ref=f.sql.prepare('SELECT track_id FROM user_playlist_tracks WHERE playlist_id=?').get('p1').track_id;
 assert.match(ref,/^peer:/);
 }finally{restore();}
 restore=withGateway({[folderA]:false,[folderB]:true});try{
 const next=await f.call('POST','/api/user/spotify-imports/imp1/refresh',{},adm);
 assert.equal(next.status,200,JSON.stringify(next.body));assert.equal(next.body.local,1);assert.equal(next.body.peer,0);
 assert.equal(f.sql.prepare('SELECT track_id FROM user_playlist_tracks WHERE playlist_id=?').get('p1').track_id,folderB,'peer slot converted to surviving local copy');
 assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM user_playlist_tracks WHERE playlist_id=?').get('p1').n,1);
 }finally{restore();}
 }finally{f.sql.close();}
});

test('gateway re-registers unchanged files on explicit refresh; ordinary Admin Delete rejects folder tracks',async()=>{
 const gateway=await readFile(new URL('../docker/gateway.mjs',import.meta.url),'utf8');
 const ui=await readFile(new URL('../public/admin.js',import.meta.url),'utf8');
 assert.match(gateway,/onlyRoot&&t\.path\.startsWith\(onlyRoot\+'\/'\)/);
 assert.match(gateway,/duplicate-survivor-verify/);assert.match(gateway,/verifySurvivingBytes/);
 assert.match(ui,/data-act="locate"/);assert.match(ui,/Repair playlist links using surviving copy/);
 const f=fixture();try{await init(f);addTrack(f,folderA);const admin=await session(f,'admin');
 const result=await f.call('DELETE','/api/admin/tracks/'+folderA,undefined,admin);
 assert.equal(result.status,409);assert.match(result.body.error,/scanned from a music folder/);
 assert.ok(f.sql.prepare('SELECT id FROM tracks WHERE id=?').get(folderA));
 }finally{f.sql.close();}
});

test('actual folder inspector detects missing, modified and symlinked paths without writing audio',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'wasp-track-'));
 try{
   const filename=path.join(dir,'song.mp3'),content=Buffer.from('music demo content');
   await writeFile(filename,content);
   const entry={path:filename,size:content.length};
   assert.equal((await inspectIndexedFile(entry)).available,true);
   const sha=createHash('sha256').update(content).digest('hex');
   assert.equal(await verifySurvivingBytes(entry,sha),true);
   assert.equal(await verifySurvivingBytes(entry,'0'.repeat(64)),false);
   assert.equal((await inspectIndexedFile({...entry,size:content.length+1})).available,false);
   assert.equal((await inspectIndexedFile({...entry,path:path.join(dir,'gone.mp3')})).status,'missing');
   const linked=path.join(dir,'alias.mp3');await symlink(filename,linked);
   assert.equal((await inspectIndexedFile({...entry,path:linked})).available,false);
   assert.equal(await verifySurvivingBytes({...entry,path:linked},sha),false);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('admin recreation prioritizes a unique locally available edition over peer matches',async()=>{
 const {autoRecreateMatch}=await import('../src/collection-recreate.js');
 const item={title:'The Song',artists:['Some Artist'],duration:180};
 const base={id:'live-1',title:'The Song',artist:'Some Artist',duration:180};
 const peer={id:'p-1',remote_id:'p-1',origin:'https://peer.example',title:'The Song',artist:'Some Artist',duration:180};
 const local=autoRecreateMatch(item,[base],[peer]);
 assert.equal(local.match?.id,base.id);assert.equal(local.match?.source,'local');
 const fallback=autoRecreateMatch(item,[],[peer]);
 assert.equal(fallback.match?.source,'peer');
 const ambiguous=autoRecreateMatch(item,[base,{...base,id:'live-2'}],[peer]);
 assert.equal(ambiguous.match,null);assert.equal(ambiguous.ambiguous,true);
});
