import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {artistDiscographyTracks,buildArtistDiscography,visibleArtistDiscography} from '../public/artist-discography.mjs';
const artistsOf=t=>Array.isArray(t.artists)&&t.artists.length?t.artists:[t.artist];
const make=(id, album, type, year, origin='')=>({id,title:`Recording ${id}`,artist:'Powerwolf',artists:['Powerwolf'],album,release_type:type,release_year:year,created_at:year*1000,duration:180,origin});

test('artist overview and full discography include every indexed album/single, with identical grid/list selections',()=>{
  const catalogue=[...Array.from({length:94},(_,i)=>make(`album-${i}`,`Album ${i}`,'album',2026-i%30)),
    ...Array.from({length:87},(_,i)=>make(`single-${i}`,`Single ${i}`,'single',2026-i%30))];
  const all=buildArtistDiscography(artistDiscographyTracks('pOwErWoLf',catalogue,artistsOf));
  assert.equal(all.length,181);
  assert.equal(visibleArtistDiscography(all,'all').length,181);
  assert.equal(visibleArtistDiscography(all,'albums').length,94);
  assert.equal(visibleArtistDiscography(all,'singles').length,87);
  assert.equal(visibleArtistDiscography(all,'all','name').length,181);
  assert.equal(visibleArtistDiscography(all,'all','name')[0].name,'Album 0');
});

test('a single or album with its own title survives when another edition of the same recording won audio deduplication',()=>{
 const original=[
  {...make('local','Call of the Wild','album',2021),title:'Call of the Wild'},
  {...make('peer-single','Call of the Wild - Single','single',2021,'https://peer.test'),title:'Call of the Wild'},
  {...make('peer-album','Wake Up the Wicked','album',2024,'https://peer.test'),title:'Call of the Wild'},
  {id:'other',title:'Not Powerwolf',artists:['Elsewhere'],artist:'Elsewhere',album:'Unrelated'}
 ];
 // The current playback catalogue may keep just 'local' for identical title/duration.
 const canonical=[original[0]];
 assert.equal(buildArtistDiscography(artistDiscographyTracks('Powerwolf',canonical,artistsOf)).length,1);
 const complete=buildArtistDiscography(artistDiscographyTracks('Powerwolf',original,artistsOf));
 assert.equal(complete.length,3);
 assert.deepEqual(complete.map(r=>r.name).sort(),['Call of the Wild','Call of the Wild - Single','Wake Up the Wicked']);
 assert.equal(complete.find(r=>r.name.endsWith('- Single')).kind,'single');
});

test('duplicate copies of one song on the same release collapse to a playable local copy; other release remains',()=>{
 const remote={...make('remote','The Sacrament of Sin','album',2018,'https://peer.test'),title:'Demons Are a Girl’s Best Friend'};
 const local={...remote,id:'local',origin:''};
 const different={...remote,id:'different',album:'Demons Are a Girl’s Best Friend - Single',release_type:'single'};
 const result=buildArtistDiscography(artistDiscographyTracks('Powerwolf',[remote,local,different],artistsOf));
 assert.equal(result.length,2);
 assert.equal(result.find(x=>x.name==='The Sacrament of Sin').tracks.length,1);
 assert.equal(result.find(x=>x.name==='The Sacrament of Sin').tracks[0].id,'local');
});

test('compilations containing a credited artist retain the other performers; generic title collisions are excluded',()=>{
 const own=make('own','Metal Soundtrack','album',2025);
 const guest={...make('guest','Metal Soundtrack','album',2025),artist:'Guest',artists:['Guest']};
 const unrelated={...guest,id:'elsewhere',album:'Greatest Hits'};
 const releases=buildArtistDiscography(artistDiscographyTracks('Powerwolf',[own,guest,unrelated],artistsOf));
 assert.equal(releases.length,1);
 assert.deepEqual(releases[0].tracks.map(t=>t.id).sort(),['guest','own']);
});

test('browser integrates uncapped release selection and album-detail fallback',()=>{
 const app=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 assert.match(app,/visibleArtistDiscography\(state\.releases,state\.type,state\.sort,state\.reverse\)/);
 assert.doesNotMatch(app,/if\(!state\.full\)releases=releases\.slice\(0,8\)/);
 assert.match(app,/artistDiscographyCatalogue=items/);
 assert.match(app,/completeRelease\.tracks\.length>group\.tracks\.length/);
 assert.match(app,/state\.visible=releases/);
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 assert.match(html,/app\.js\?v=18\.4\.0f/);
});

import {runInNewContext} from 'node:vm';
test('actual discography renderer emits all grid and list cards, and switches tabs without capping',()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 const start=source.indexOf('function paintArtistDiscography() {');
 const end=source.indexOf('function openArtistImage(',start);
 assert.ok(start>=0&&end>start);
 const code=source.slice(start,end)+'\npaintArtistDiscography;';
 const records=[...Array.from({length:44},(_,i)=>make(`album${i}`,`Album ${i}`,'album',2025)),
  ...Array.from({length:38},(_,i)=>make(`single${i}`,`Single ${i}`,'single',2025))];
 const releases=buildArtistDiscography(records);
 const el={innerHTML:''};
 const state={name:'Powerwolf',releases,full:false,type:'all',display:'grid',sort:'date',expanded:null,visible:[]};
 const render=runInNewContext(code,{
   artistDiscographyView:state,$:()=>el,visibleArtistDiscography,
   artistReleaseMarkup:(r,i,display)=>`<div class="smoke-${display}" data-release="${i}"></div>`,
   empty:()=>'',enc:encodeURIComponent,esc:String,plural:(n)=>String(n),
 });
 render();
 assert.equal((el.innerHTML.match(/class="smoke-grid"/g)||[]).length,82);
 assert.equal(state.visible.length,82);
 for(const [type,expected] of [['albums',44],['singles',38],['all',82]]){
   state.type=type;render();assert.equal(state.visible.length,expected);
 }
 state.display='list';render();
 assert.equal((el.innerHTML.match(/class="smoke-list"/g)||[]).length,82);
 assert.equal(state.visible.length,82);
});

test('album page can open an edition that exists only in an alternate raw catalogue record',()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 const start=source.indexOf('function albumPage(el, artist, album) {');
 const end=source.indexOf('// v18.2.0: the artist landing',start);
 const code=source.slice(start,end)+'\nalbumPage;';
 const raw={...make('hidden-peer','Previously Hidden EP','single',2022,'https://peer.test'),title:'Track from hidden EP'};
 const element={innerHTML:''};const sandboxView={};
 const normalize=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
 const context={
   tracks:[],artistDiscographyCatalogue:[raw],artistsOf,buildAlbums:()=>[],
   albumIdentity:normalize,normalizeRecording:normalize,
   buildArtistDiscography,artistDiscographyTracks,
   byTrack:(a,b)=>0,view:sandboxView,art:()=>'',albumArt:()=>'',actions:()=>'',albumReactionControls:()=>'',
   row:()=>'<button class="row"></button>',numLabel:()=>1,plural:n=>`${n} song`,
   esc:String,empty:()=>'',noView:()=>{},
 };
 const fn=runInNewContext(code,context);
 fn(element,'Powerwolf','Previously Hidden EP');
 assert.match(element.innerHTML,/Previously Hidden EP/);
 assert.match(element.innerHTML,/class="row"/);
 assert.equal(context.view.ids[0],'hidden-peer');
});
