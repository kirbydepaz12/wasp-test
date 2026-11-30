import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from '../src/index.js';
import {visibleArtistDiscography} from '../public/artist-discography.mjs';
import {searchFilenameDuplicates} from '../src/filename-duplicates.js';
import {ensurePeerInteractionSchema,pullPeerInteractionSnapshot,peerStarRankingRows} from '../src/peer-interactions.js';

function fixture(){
  const sql=new DatabaseSync(':memory:');
  class Q{constructor(s,a=[]){this.s=s;this.a=a}bind(...a){return new Q(this.s,a)}async first(){return sql.prepare(this.s).get(...this.a)||null}async all(){return {results:sql.prepare(this.s).all(...this.a)}}async run(){return {meta:{changes:sql.prepare(this.s).run(...this.a).changes}}}}
  const DB={prepare:s=>new Q(s),batch:async commands=>{sql.exec('BEGIN');try{const out=[];for(const item of commands)out.push(await item.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={DB,SCANNER_SECRET:'test-secret',WASP_RUNTIME:'docker',WASP_DUPLICATE_WRITABLE_ROOTS:'/music-cloud',
    MUSIC:{get:async()=>null,head:async()=>({size:512}),put:async()=>{},delete:async()=>{},list:async()=>({objects:[]})},
    ASSETS:{fetch:async()=>new Response('missing',{status:404})}};
  const call=async(method,path,body,token='',extraHeaders={})=>{
    const r=await worker.fetch(new Request('https://wasp.test'+path,{method,headers:{...(token?{cookie:'sid='+token}:{}),...(body?{'content-type':'application/json'}:{}),...extraHeaders},body:body?JSON.stringify(body):undefined}),env,{waitUntil:()=>{}});
    return {status:r.status,body:await r.json().catch(()=>null),headers:r.headers};
  };
  return {sql,env,call};
}
async function session(f,role,userId){
  const token=crypto.randomUUID(),hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)))].map(x=>x.toString(16).padStart(2,'0')).join('');
  f.sql.prepare('INSERT INTO sessions(token,expires,role,user_id) VALUES(?,?,?,?)').run(hash,Date.now()+9999999,role,userId||null);return token;
}
async function init(f){await f.call('GET','/api/tracks');}

// Filename is just a discovery filter; even '(1)' does not authorize deletion.
test('filename subtab searches basename, shows red unique files, and restricts delete permission',async()=>{
 const f=fixture();try{
  await init(f);const admin=await session(f,'admin');
  const h='a'.repeat(64),ids=['folder-'+'a'.repeat(40),'folder-'+'b'.repeat(40),'folder-'+'c'.repeat(40)];
  for(const id of ids)f.sql.prepare('INSERT INTO tracks(id,title,artist,album,created_at,plays) VALUES(?,?,?,?,?,0)').run(id,'Identical','Band','Release',1);
  for(const [idx,id] of ids.entries())f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)')
    .run(id,idx<2?h:'b'.repeat(64),100,1,`/music-cloud/tracks/song (${idx===2?'1':idx+1}).mp3`,Date.now());
  assert.equal((await f.call('GET','/api/admin/duplicates/filenames?q=(1)')).status,403);
  const result=await f.call('GET','/api/admin/duplicates/filenames?q=(1)',null,admin);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.items.length,2);
  assert.equal(result.body.items.filter(x=>x.copies===1&&x.can_delete===false).length,1);
  assert.equal(result.body.items.filter(x=>x.copies===2&&x.can_delete===true).length,1);
  const folderSearch=await f.call('GET','/api/admin/duplicates/filenames?q=tracks',null,admin);
  assert.equal(folderSearch.body.items.length,0,'directory names alone must not match');
 }finally{f.sql.close();}
});

test('admin creates owned draft playlist, then Done promotes to manageable server playlist',async()=>{
 const f=fixture();try{
  await init(f);const admin=await session(f,'admin');
  const pre=await f.call('GET','/api/user/playlists',null,admin);assert.equal(pre.status,200);assert.deepEqual(pre.body,[]);
  const created=await f.call('POST','/api/user/playlists',{name:'Admin draft'},admin);
  assert.equal(created.status,201,JSON.stringify(created.body));
  // Even an explicit Publish toggle must not leak unfinished admin drafts
  // into the public user-playlist catalogue.
  const rename=await f.call('PATCH','/api/user/playlists/'+created.body.id,{is_public:true},admin);
  assert.equal(rename.status,200);
  const draft=f.sql.prepare('SELECT is_public FROM user_playlists WHERE id=?').get(created.body.id);
  assert.equal(draft.is_public,0);
  const owner=f.sql.prepare('SELECT user_id FROM user_playlists WHERE id=?').get(created.body.id);
  assert.equal(owner.user_id,'__wasp_admin__');
  const trackId=crypto.randomUUID();
  f.sql.prepare('INSERT INTO tracks(id,title,artist,album,duration,size,created_at,plays) VALUES(?,?,?,?,?,?,?,0)').run(trackId,'Demo song','Demo artist','Demo album',180,1024,Date.now());
  const link=await f.call('POST','/api/user/playlists/'+created.body.id+'/tracks',{track_id:trackId},admin);
  assert.equal(link.status,200,JSON.stringify(link.body));
  await f.call('GET','/api/user/spotify-imports',null,admin);
  f.sql.prepare(`INSERT INTO spotify_user_imports(id,user_id,playlist_id,spotify_url,cover_url,tracks_json,total,partial,missing,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('import-admin','__wasp_admin__',created.body.id,
      'https://open.spotify.com/playlist/ABCDEFGHIJKLMNOPQRSTUV','',JSON.stringify([{t:'Demo song',a:'Demo artist'}]),1,0,0,Date.now(),Date.now());
  const result=await f.call('POST','/api/user/spotify-imports/import-admin/complete',{confirm_partial:false},admin);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.promoted,true);
  const live=f.sql.prepare('SELECT id,name FROM playlists WHERE id=?').get(result.body.server_playlist_id);
  assert.equal(live.name,'Admin draft');
  const link2=f.sql.prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id=?').get(live.id);
  assert.equal(link2.track_id,trackId);
  assert.equal(f.sql.prepare('SELECT * FROM user_playlists WHERE id=?').get(created.body.id),undefined);
  assert.equal(f.sql.prepare('SELECT * FROM spotify_user_imports WHERE id=?').get('import-admin'),undefined);
  const publicServer=await f.call('GET','/api/playlists');assert.ok(publicServer.body.find(p=>p.id===live.id));
  const publicUser=await f.call('GET','/api/user-playlists');assert.equal(publicUser.body.some(p=>p.id===created.body.id),false);
  const notAdmin=await f.call('GET','/api/user/playlists');assert.equal(notAdmin.status,401);
 }finally{f.sql.close();}
});

test('decade grouping preserves 30+ releases and reverses year/name order',()=>{
 const entries=[{name:'A',year:2024,kind:'album',created:4},{name:'B',year:2021,kind:'album',created:3},
  {name:'C',year:2018,kind:'single',created:2},{name:'D',year:2009,kind:'album',created:1}];
 const direct=visibleArtistDiscography(entries,'all','date');assert.deepEqual(direct.map(x=>x.name),['A','B','C','D']);
 assert.deepEqual(visibleArtistDiscography(entries,'all','date',true).map(x=>x.name),['D','C','B','A']);
 assert.deepEqual(visibleArtistDiscography(entries,'singles','name').map(x=>x.name),['C']);
 assert.deepEqual(visibleArtistDiscography(entries,'all','name',true).map(x=>x.name),['D','C','B','A']);
 const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 assert.match(app,/artist-decade-heading/);assert.match(app,/data-artist-reverse/);
 assert.match(app,/updatePlayingTitleScroll/);assert.match(app,/pointermove/);
 const css=readFileSync(new URL('../public/style.css',import.meta.url),'utf8');assert.match(css,/animation-play-state:paused/);
});

test('peer interaction pull saves no voters; repeating the snapshot does not increase counts',async()=>{
 const f=fixture(),before=globalThis.fetch;let heartCount=3;
 globalThis.fetch=async input=>{
  const u=new URL(String(input));
  if(u.pathname==='/api/tracks')return Response.json([{id:'local-song',title:'Track',artist:'Artist',album:'Record',duration:198,hearts:heartCount}]);
  if(u.pathname==='/api/track-reaction-counts')return Response.json([{id:'local-song',hearts:heartCount}]);
  if(u.pathname==='/api/entity-reactions')return Response.json({artist:{Artist:{hearts:7}},album:{},playlist:{'server-1':{hearts:2}}});
  if(u.pathname==='/api/playlists')return Response.json([{id:'server-1'}]);
  if(u.pathname==='/api/stars/rankings')return Response.json({items:u.searchParams.get('type')==='track'?[{key:'local-song',votes:2,score:9}]:[]});
  return Response.json({error:'Not found'},{status:404});
 };
 try{
  await ensurePeerInteractionSchema(f.env.DB);
  const first=await pullPeerInteractionSnapshot(f.env.DB,'https://other-peer.test');assert.equal(first.saved,3,JSON.stringify(first));
  const remote=(await peerStarRankingRows(f.env.DB,'track'))[0];
  assert.equal(remote.key,'https://other-peer.test|local-song');assert.equal(remote.score,9);
  assert.equal(f.sql.prepare('SELECT hearts FROM peer_interaction_snapshots WHERE type=?').get('track').hearts,3);
  await pullPeerInteractionSnapshot(f.env.DB,'https://other-peer.test');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM peer_interaction_snapshots').get().n,3);
  heartCount=1;await pullPeerInteractionSnapshot(f.env.DB,'https://other-peer.test');
  assert.equal(f.sql.prepare('SELECT hearts FROM peer_interaction_snapshots WHERE type=?').get('track').hearts,1);
  const payload=JSON.stringify(f.sql.prepare('SELECT * FROM peer_interaction_snapshots').all());
  assert.doesNotMatch(payload,/voter|user_id|cookie|email/);
 }finally{globalThis.fetch=before;f.sql.close();}
});

test('old audio URLs resolve a surviving duplicate and secure internal alias requires a scanner secret',async()=>{
 const f=fixture();try{
  await init(f);
  f.sql.prepare('CREATE TABLE IF NOT EXISTS deleted_duplicate_routes(old_id TEXT PRIMARY KEY,new_id TEXT NOT NULL,sha256 TEXT NOT NULL,created_at INTEGER NOT NULL)').run();
  const older='folder-'+'a'.repeat(40),target='folder-'+'b'.repeat(40);
  f.sql.prepare('INSERT INTO tracks(id,title,artist,album,created_at,plays) VALUES(?,?,?,?,?,0)').run(target,'survivor','Artist','Album',Date.now());
  f.sql.prepare('INSERT INTO deleted_duplicate_routes VALUES(?,?,?,?)').run(older,target,'c'.repeat(64),Date.now());
  assert.equal((await f.call('GET','/api/internal/duplicate-route?id='+older)).status,403);
  const route=await f.call('GET','/api/internal/duplicate-route?id='+older,null,'',{'x-scanner-secret':'test-secret'});
  assert.equal(route.status,200);assert.equal(route.body.id,target);
  // Direct Worker audio route redirects to the live folder route; Docker's
  // gateway streams the new indexed filename after the same secret lookup.
  const res=await worker.fetch(new Request('https://wasp.test/audio/'+older),f.env,{});
  assert.equal(res.status,307);assert.match(res.headers.get('location'),new RegExp('/audio/'+target+'$'));
 }finally{f.sql.close();}
});

test('public hearts and stars include imported aggregate snapshots without mixing different peer playlist identities',async()=>{
 const f=fixture();try{
  await init(f);await ensurePeerInteractionSchema(f.env.DB);
  const now=Date.now();
  for(const [origin,type,key,hearts,votes,score] of [
   ['https://peer-a.test','track','remote-song',4,3,12],
   ['https://peer-a.test','artist','Artist A',2,0,0],
   ['https://peer-b.test','artist','Artist A',5,0,0],
   ['https://peer-a.test','playlist','shared-id',3,1,5],
   ['https://peer-b.test','playlist','shared-id',6,2,8]
  ])f.sql.prepare(`INSERT INTO peer_interaction_snapshots(origin,type,item_key,hearts,votes,score,updated_at,title,artist,album,duration,cover_url)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(origin,type,key,hearts,votes,score,now,
      type==='track'?'Remote Song':'',type==='track'?'Performer':'','','', '');
  const entities=await f.call('GET','/api/entity-reactions');
  assert.equal(entities.status,200,JSON.stringify(entities.body));
  assert.equal(entities.body.artist['Artist A'].hearts,7);
  assert.equal(entities.body.playlist['https://peer-a.test|shared-id'].hearts,3);
  assert.equal(entities.body.playlist['https://peer-b.test|shared-id'].hearts,6);
  const stars=await f.call('GET','/api/stars/rankings?type=track');
  assert.equal(stars.status,200,JSON.stringify(stars.body));
  assert.equal(stars.body.items.find(r=>r.key==='https://peer-a.test|remote-song')?.score,12);
  const playlist=await f.call('GET','/api/stars/rankings?type=playlist');
  assert.deepEqual(playlist.body.items.map(r=>r.key).sort(),['https://peer-a.test|shared-id','https://peer-b.test|shared-id']);
  const songs=await f.call('GET','/api/peer-reactions');
  assert.equal(songs.body.find(r=>r.remote_id==='remote-song')?.hearts,4);
  assert.equal((await f.call('POST','/api/admin/telemetry/interactions/pull',{peers:['https://peer-a.test']})).status,403);
  const admin=await session(f,'admin');
  assert.equal((await f.call('POST','/api/admin/telemetry/interactions/pull',{peers:['https://unapproved.test']},admin)).status,403);
 }finally{f.sql.close();}
});

test('filename search pages through 155 numbered MP3s without skipping the boundary',async()=>{
 const f=fixture();try{
  await init(f);const admin=await session(f,'admin');
  // Every file is unique and must be blocked from deletion, even if numbered.
  for(let i=0;i<155;i++){
    const id='folder-'+i.toString(16).padStart(40,'0'),hash=i.toString(16).padStart(64,'0');
    f.sql.prepare('INSERT INTO tracks(id,title,artist,album,created_at,plays) VALUES(?,?,?,?,?,0)').run(id,'Song'+i,'A','Release',Date.now());
    f.sql.prepare('INSERT INTO file_fingerprints(track_id,sha256,size,mtime_ms,source_path,scanned_at) VALUES(?,?,?,?,?,?)')
     .run(id,hash,100,1,'/music-cloud/Song ('+String(i).padStart(3,'0')+').mp3',Date.now());
  }
  const page1=await f.call('GET','/api/admin/duplicates/filenames?q=Song',null,admin);
  assert.equal(page1.status,200,JSON.stringify(page1.body));
  assert.equal(page1.body.items.length,150);
  assert.equal(page1.body.next_offset,150);
  const page2=await f.call('GET','/api/admin/duplicates/filenames?q=Song&offset=150',null,admin);
  assert.equal(page2.body.items.length,5);
  assert.equal(page2.body.next_offset,null);
  const all=[...page1.body.items,...page2.body.items];
  assert.equal(new Set(all.map(x=>x.id)).size,155);
  assert.equal(all.every(x=>x.can_delete===false),true);
 }finally{f.sql.close();}
});

test('local-only interaction export excludes imported counts, voters, private user playlists and remote star keys',async()=>{
 const f=fixture();try{
  await init(f);await ensurePeerInteractionSchema(f.env.DB);
  const tid=crypto.randomUUID(),sid=crypto.randomUUID();
  f.sql.prepare('INSERT INTO tracks(id,title,artist,album,created_at,plays) VALUES(?,?,?,?,?,0)').run(tid,'My Song','A','B',1);
  f.sql.prepare('INSERT INTO reactions(track_id,voter,kind) VALUES(?,?,?)').run(tid,'private-person-token','heart');
  f.sql.prepare('INSERT INTO playlists(id,name,created_at) VALUES(?,?,?)').run(sid,'My Server Playlist',Date.now());
  f.sql.prepare('INSERT INTO entity_reactions(kind,entity,voter,reaction) VALUES(?,?,?,?)').run('playlist',sid,'private-voter','heart');
  f.sql.prepare('INSERT INTO entity_reactions(kind,entity,voter,reaction) VALUES(?,?,?,?)').run('playlist','remote-other-id','private-voter','heart');
  f.sql.prepare(`CREATE TABLE IF NOT EXISTS star_votes(target_type TEXT NOT NULL,target_key TEXT NOT NULL,voter TEXT NOT NULL,stars INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(target_type,target_key,voter))`).run();
  f.sql.prepare('INSERT INTO star_votes(target_type,target_key,voter,stars,updated_at) VALUES(?,?,?,?,?)').run('track',tid,'private-voter',4,Date.now());
  f.sql.prepare('INSERT INTO star_votes(target_type,target_key,voter,stars,updated_at) VALUES(?,?,?,?,?)').run('track','https://peer-x.test|remote-track','private-voter',5,Date.now());
  f.sql.prepare('INSERT INTO peer_interaction_snapshots(origin,type,item_key,hearts,votes,score,updated_at) VALUES(?,?,?,?,?,?,?)').run('https://peer-x.test','artist','A',999,0,0,Date.now());
  const res=await f.call('GET','/api/interactions/export');
  assert.equal(res.status,200,JSON.stringify(res.body));
  assert.equal(res.body.version,1);
  const items=res.body.items;
  assert.equal(items.find(x=>x.type==='track'&&x.key===tid)?.hearts,1);
  assert.equal(items.find(x=>x.type==='track'&&x.key===tid)?.score,4);
  assert.equal(items.find(x=>x.type==='playlist'&&x.key===sid)?.hearts,1);
  assert.equal(items.some(x=>x.key==='remote-other-id'||x.key==='https://peer-x.test|remote-track'),false);
  assert.equal(items.some(x=>x.type==='artist'&&x.key==='A'),false,'previously imported peer hearts must not be re-exported');
  assert.doesNotMatch(JSON.stringify(res.body),/private-person-token|private-voter/);
 }finally{f.sql.close();}
});

test('modern peer snapshot uses source-local summary and never double-counts peer-imported reactions',async()=>{
 const f=fixture(),orig=globalThis.fetch;let requestLog=[];
 globalThis.fetch=async input=>{const u=new URL(String(input));requestLog.push(u.pathname);
  if(u.pathname==='/api/interactions/export')return Response.json({version:1,items:[{type:'artist',key:'X',hearts:2},{type:'track',key:'123',hearts:5,votes:1,score:5,title:'Alive'}]});
  throw Error('No legacy request should be sent');
 };
 try{
  const result=await pullPeerInteractionSnapshot(f.env.DB,'https://another-peer.test');
  assert.equal(result.saved,2);
  assert.deepEqual(requestLog,['/api/interactions/export']);
  await pullPeerInteractionSnapshot(f.env.DB,'https://another-peer.test');
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM peer_interaction_snapshots').get().n,2);
  assert.equal(f.sql.prepare("SELECT hearts FROM peer_interaction_snapshots WHERE type='artist'").get().hearts,2);
 }finally{globalThis.fetch=orig;f.sql.close();}
});
