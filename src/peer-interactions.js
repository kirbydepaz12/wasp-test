import {requireNoRedirect} from './peer-fetch.js';
// Aggregate-only peer snapshots: no account IDs, IPs or voter tokens.
// Each peer has a single independent snapshot to avoid replay double-counting.
const TYPES=new Set(['track','album','artist','playlist']);
export function safeInteractionRow(row){
  if(!row||!TYPES.has(row.type)||typeof row.key!=='string'||row.key.length<1||row.key.length>512)return null;
  const num=(v,max=1e8)=>Number.isFinite(Number(v))?Math.max(0,Math.min(max,Math.trunc(Number(v)))):0;
  const hearts=num(row.hearts),votes=num(row.votes),score=num(row.score,5e8);
  if(!hearts&&!votes&&!score)return null;
  return {type:row.type,key:row.key,hearts,votes,score,
    title:String(row.title||'').slice(0,200),artist:String(row.artist||'').slice(0,160),
    album:String(row.album||'').slice(0,200),duration:num(row.duration,100000),cover_url:String(row.cover_url||'').slice(0,500)};
}
export async function ensurePeerInteractionSchema(DB){
  await DB.prepare(`CREATE TABLE IF NOT EXISTS peer_interaction_snapshots (
    origin TEXT NOT NULL,type TEXT NOT NULL,item_key TEXT NOT NULL,hearts INTEGER NOT NULL DEFAULT 0,
    votes INTEGER NOT NULL DEFAULT 0,score INTEGER NOT NULL DEFAULT 0,title TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',album TEXT NOT NULL DEFAULT '',duration INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT NOT NULL DEFAULT '',updated_at INTEGER NOT NULL,PRIMARY KEY(origin,type,item_key))`).run();
  await DB.prepare('CREATE INDEX IF NOT EXISTS idx_peer_interaction_type ON peer_interaction_snapshots(type,item_key)').run();
}
async function readPeer(origin,path,{optional=false}={}){
  const target=new URL(path,origin+'/');
  if(target.origin!==new URL(origin).origin)throw Error('Peer URL escaped its approved origin');
  const response=requireNoRedirect(await fetch(target.toString(),{redirect:'manual',signal:AbortSignal.timeout(15000),headers:{'accept':'application/json'}}));
  if(!response.ok){if(optional&&(response.status===404||response.status===403))return null;throw Error(`${path}: HTTP ${response.status}`);}
  const length=Number(response.headers.get('content-length')||0);
  if(length>16*1024*1024)throw Error('Peer response too large');
  const raw=await response.text();if(raw.length>16*1024*1024)throw Error('Peer response exceeded 16 MB');
  return JSON.parse(raw);
}
export async function pullPeerInteractionSnapshot(DB,origin){
  await ensurePeerInteractionSchema(DB);
  // Modern peers provide an explicit origin-local aggregate feed. Never
  // import statistics that peer previously copied from some other peer:
  // doing so would inflate totals when A pulls B and B pulls A.
  const direct=await readPeer(origin,'/api/interactions/export',{optional:true});
  if(direct?.version===1 && Array.isArray(direct.items)){
    const items=direct.items.slice(0,2500).map(safeInteractionRow).filter(Boolean);
    return storeSnapshot(DB,origin,items,{track_count:items.filter(r=>r.type==='track').length,scope:'Source-local public aggregates; no voters or previously imported reactions'});
  }
  // Compatibility: older peers have not yet been upgraded to the local-only
  // feed. They cannot contain this version's imported snapshots.
  const [counts,starsTrack,starsArtist,starsAlbum,starsPlaylist,entities,tracks]=await Promise.all([
    readPeer(origin,'/api/track-reaction-counts'),
    readPeer(origin,'/api/stars/rankings?type=track',{optional:true}),
    readPeer(origin,'/api/stars/rankings?type=artist',{optional:true}),
    readPeer(origin,'/api/stars/rankings?type=album',{optional:true}),
    readPeer(origin,'/api/stars/rankings?type=playlist',{optional:true}),
    readPeer(origin,'/api/entity-reactions',{optional:true}),
    readPeer(origin,'/api/tracks')
  ]);
  if(!Array.isArray(counts)||!Array.isArray(tracks))throw Error('The peer did not return a compatible catalogue and reactions feed.');
  const indexed=new Map(tracks.filter(t=>t&&typeof t.id==='string').map(t=>[t.id,t]));
  const map=new Map(),add=(type,key,patch)=>{
    const id=type+'\x1f'+key,prev=map.get(id)||{type,key,hearts:0,votes:0,score:0};
    map.set(id,{...prev,...patch});
  };
  // Only local catalogue tracks: never re-export a peer's imported votes.
  for(const row of counts){const track=indexed.get(row.id);if(!track)continue;
    const hearts=Math.max(0,Number(row.hearts)||0);if(hearts) add('track',row.id,{...track,hearts});}
  for(const [type,body] of [['track',starsTrack],['artist',starsArtist],['album',starsAlbum],['playlist',starsPlaylist]]){
    for(const row of Array.isArray(body?.items)?body.items:[]){
      const key=String(row.key||'');if(!key)continue;
      if(type==='track'&&!indexed.has(key))continue;
      if(type==='track')add(type,key,{...indexed.get(key),votes:row.votes,score:row.score});
      else add(type,key,{votes:row.votes,score:row.score});
    }
  }
  for(const type of ['artist','album'])for(const [key,v] of Object.entries(entities?.[type]||{})){
    if(Number(v.hearts)>0)add(type,key,{hearts:v.hearts});
  }
  // Remote private-user playlists are deliberately excluded. Server playlist
  // hearts may be imported, but the opaque playlist id is origin-scoped.
  const publicPlaylists=await readPeer(origin,'/api/playlists',{optional:true});
  const allowed=new Set(Array.isArray(publicPlaylists)?publicPlaylists.map(p=>p.id):[]);
  for(const [key,v] of Object.entries(entities?.playlist||{})){
    if(allowed.has(key)&&Number(v.hearts)>0)add('playlist',key,{hearts:v.hearts});
  }
  const items=[...map.values()].map(safeInteractionRow).filter(Boolean).slice(0,1250);
  return storeSnapshot(DB,origin,items,{track_count:indexed.size,scope:'Legacy public aggregates; no voters imported'});
}
async function storeSnapshot(DB,origin,items,{track_count,scope}){
  const stamp=Date.now();let persisted=0;
  for(let i=0;i<items.length;i+=35){
    const batch=items.slice(i,i+35).map(r=>DB.prepare(`INSERT INTO peer_interaction_snapshots
      (origin,type,item_key,hearts,votes,score,title,artist,album,duration,cover_url,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(origin,type,item_key) DO UPDATE SET
      hearts=excluded.hearts,votes=excluded.votes,score=excluded.score,
      title=excluded.title,artist=excluded.artist,album=excluded.album,duration=excluded.duration,
      cover_url=excluded.cover_url,updated_at=excluded.updated_at`)
      .bind(origin,r.type,r.key,r.hearts,r.votes,r.score,r.title,r.artist,r.album,r.duration,r.cover_url,stamp));
    await DB.batch(batch);persisted+=batch.length;
  }
  await DB.prepare('DELETE FROM peer_interaction_snapshots WHERE origin=? AND updated_at<>?').bind(origin,stamp).run();
  return {origin,saved:persisted,track_count,limited:items.length>=1250,scope};
}
export async function peerStarRankingRows(DB,type){
  await ensurePeerInteractionSchema(DB);
  const rows=(await DB.prepare(`SELECT origin,item_key AS key,hearts,votes,score
    FROM peer_interaction_snapshots WHERE type=? AND votes>0 ORDER BY score DESC LIMIT 500`).bind(type).all()).results||[];
  return rows.map(r=>({...r,key:['track','playlist'].includes(type)?r.origin+'|'+r.key:r.key}));
}
