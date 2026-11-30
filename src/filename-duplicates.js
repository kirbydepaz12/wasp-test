// Filename search is an admin-only view over recent SHA-256 folder scan data.
// Filename similarity is never proof that two audio files are duplicates.
export function normalizeFileSearch(value) {
  const q=String(value||'').trim().slice(0,140);
  if(q.length<2)throw Error('Type at least two filename characters.');
  if(/[\x00-\x1f]/.test(q))throw Error('Invalid filename search.');
  return q;
}
export function writableDuplicateRoots(value) {
  return String(value||'').split(',').map(s=>s.trim())
    .filter(root=>/^\/(?:music[\w-]*|dmx-(?:auto|manual))$/.test(root)&&root!=='/music');
}
export function duplicateFilenameRow(row,rootList,runtime='docker') {
  const basename=String(row.source_path||'').split('/').pop()||'';
  const count=Number(row.copies)||0;
  const writable=runtime==='docker'&&rootList.some(root=>String(row.source_path||'').startsWith(root+'/'));
  const reason=count<=1?'No matching SHA-256 copy exists — do not delete':
    Number(row.plays)>0?'Protected: listening history':
    Number(row.refs)>0?'Protected: playlist or reaction reference':
    Number(row.streaming)>0?'Protected: currently streaming':
    !writable?'Read-only folder or not authorized for deletion':null;
  return {...row,filename:basename,copies:count,can_delete:!reason,reason};
}
export async function searchFilenameDuplicates(DB,{query,roots=[],runtime='docker',offset=0}={}){
  const term=normalizeFileSearch(query);
  const safe=term.replace(/[\\%_]/g,'\\$&');
  const start=Math.max(0,Math.min(10000,Math.floor(Number(offset)||0)));
  // A bounded query followed by a basename-only check: searching a folder
  // name must not accidentally select every file in that directory.
  const items=(await DB.prepare(`SELECT f.track_id AS id,f.source_path,f.sha256 AS sha,f.size,t.title,t.artist,t.plays,
    (SELECT COUNT(*) FROM file_fingerprints x WHERE x.sha256=f.sha256)+
    (SELECT COUNT(*) FROM tracks u WHERE u.hash=f.sha256) AS copies,
    (SELECT COUNT(*) FROM playlist_tracks p WHERE p.track_id=f.track_id)+
    (SELECT COUNT(*) FROM user_playlist_tracks u WHERE u.track_id=f.track_id)+
    (SELECT COUNT(*) FROM reactions r WHERE r.track_id=f.track_id)+
    (SELECT COUNT(*) FROM user_song_reactions ur WHERE ur.track_id=f.track_id) AS refs,
    (SELECT COUNT(*) FROM active_streams a WHERE a.origin='' AND a.track_id=f.track_id AND a.expires_at>?) AS streaming
    FROM file_fingerprints f JOIN tracks t ON t.id=f.track_id
    WHERE f.source_path LIKE ? ESCAPE '\\' ORDER BY f.source_path LIMIT 151 OFFSET ?`)
    .bind(Date.now(),'%'+safe+'%',start).all()).results||[];
  const filtered=items.filter(r=>r.source_path.split('/').pop().toLowerCase().includes(term.toLowerCase()));
  return {query:term,items:filtered.slice(0,150).map(r=>duplicateFilenameRow(r,roots,runtime)),
    next_offset:items.length===151?start+150:null,scanned:items.length,note:'Results use SHA-256 fingerprints, not filename similarity. Only eligible duplicates can be deleted.'};
}
