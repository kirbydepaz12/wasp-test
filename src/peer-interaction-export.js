// Public aggregate *local* interaction feed. It excludes imported peer
// snapshots, raw voter identities, private user playlists, and peer-track IDs.
// Recipients must still independently authorize and trust this server.
export async function localInteractionExport(DB){
  const entries=new Map();
  function push(type,key,field,value,info={}){
    if(!key)return;
    const k=type+'\x1f'+key,existing=entries.get(k)||{type,key,hearts:0,votes:0,score:0};
    existing[field]=Number(value)||0;
    for(const [prop,v] of Object.entries(info))if(['title','artist','album','duration','cover_url'].includes(prop))existing[prop]=v;
    entries.set(k,existing);
  }
  const localTracks=(await DB.prepare(`SELECT t.id,t.title,t.artist,t.album,t.duration,
    COUNT(CASE WHEN r.kind='heart' THEN 1 END) AS hearts
    FROM tracks t JOIN reactions r ON r.track_id=t.id
    GROUP BY t.id HAVING hearts>0 LIMIT 1250`).all()).results||[];
  for(const t of localTracks)push('track',t.id,'hearts',t.hearts,{title:t.title,artist:t.artist,album:t.album,duration:t.duration});
  const entities=(await DB.prepare(`SELECT e.kind AS type,e.entity AS key,COUNT(*) AS hearts
    FROM entity_reactions e LEFT JOIN playlists p ON p.id=e.entity AND e.kind='playlist'
    WHERE e.reaction='heart' AND e.kind IN ('artist','album','playlist')
    AND (e.kind!='playlist' OR p.id IS NOT NULL)
    GROUP BY e.kind,e.entity LIMIT 1250`).all()).results||[];
  for(const row of entities)push(row.type,row.key,'hearts',row.hearts);
  try {
    const stars=(await DB.prepare(`SELECT s.target_type AS type,s.target_key AS key,
      COUNT(*) AS votes,SUM(s.stars) AS score FROM star_votes s
      WHERE (s.target_type='track' AND EXISTS(SELECT 1 FROM tracks t WHERE t.id=s.target_key))
      OR (s.target_type='playlist' AND EXISTS(SELECT 1 FROM playlists p WHERE p.id=s.target_key))
      OR s.target_type IN ('artist','album')
      GROUP BY s.target_type,s.target_key LIMIT 1250`).all()).results||[];
    for(const row of stars){
      if(!entries.has(row.type+'\x1f'+row.key) && row.type==='track'){
        const t=await DB.prepare('SELECT title,artist,album,duration FROM tracks WHERE id=?').bind(row.key).first();
        push(row.type,row.key,'votes',row.votes,t||{});
      }else push(row.type,row.key,'votes',row.votes);
      push(row.type,row.key,'score',row.score);
    }
  }catch(error){if(!/no such table:\s*star_votes/i.test(String(error.message)))throw error;}
  return {version:1,scope:'Local public aggregate reactions only; no individual votes, accounts or imported peer statistics',
    items:[...entries.values()].slice(0,2500)};
}
