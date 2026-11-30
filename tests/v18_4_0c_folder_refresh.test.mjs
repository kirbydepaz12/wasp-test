import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {scanBaseline,trackInMusicRoot} from '../docker/music-folders.mjs';
import worker from '../src/index.js';

test('single-folder refresh inventory preserves unrelated mounts and removes stale selected-folder entries',()=>{
  const persisted=new Map([
    ['old',{path:'/music/old.mp3'}],
    ['other',{path:'/music2/keep.mp3'}],
    ['nested-other',{path:'/music-cloud/keep.mp3'}],
  ]);
  const live=new Map([['old',{path:'/music/old.mp3'}],['other',{path:'/music2/keep.mp3'}]]);
  assert.equal(trackInMusicRoot('/music/album/song.mp3','/music'),true);
  assert.equal(trackInMusicRoot('/music2/album/song.mp3','/music'),false);
  assert.equal(trackInMusicRoot('/music-cloud/song.mp3','/music'),false);
  assert.equal(trackInMusicRoot('/music-old/song.mp3','/music'),false);
  assert.equal(trackInMusicRoot('/music','/music'),false);
  assert.equal(trackInMusicRoot('/music/../config/key','/music'),false);
  const retained=scanBaseline(persisted,live,'/music');
  assert.deepEqual([...retained.keys()].sort(),['nested-other','other']);
  retained.set('new',{path:'/music/new.mp3'});
  assert.equal(retained.get('other').path,'/music2/keep.mp3');
  assert.equal(scanBaseline(persisted,live).size,0,'full refresh rebuilds inventory');
});

test('Music Folders UI has a Refresh action per root and the scanner accepts an independent targeted request',async()=>{
  const ui=await readFile(new URL('../public/admin.js',import.meta.url),'utf8');
  const gateway=await readFile(new URL('../docker/gateway.mjs',import.meta.url),'utf8');
  const html=await readFile(new URL('../public/admin.html',import.meta.url),'utf8');
  assert.match(ui,/data-folder-refresh=/);
  assert.match(ui,/post\('\/api\/admin\/music-folders\/refresh'/);
  assert.match(ui,/data\.scanning\?'disabled/);
  assert.match(gateway,/if\(scanning\)\{send\(409/);
  assert.match(gateway,/activeRoots\(\)\.includes\(folder\)/);
  assert.match(gateway,/await verifyMusicRoot\(folder\)/);
  assert.match(gateway,/void scan\(folder\)/);
  assert.match(gateway,/const found=scanBaseline\(persisted\.tracks,catalogue/);
  assert.match(html,/Only registered, mounted folders are scanned/);
});

test('refresh endpoint is admin-only and proxies the one-root scan to Docker with the scanner secret',async()=>{
 const sql=new DatabaseSync(':memory:');
 class Q{constructor(s,a=[]){this.s=s;this.a=a}bind(...a){return new Q(this.s,a)}async first(){return sql.prepare(this.s).get(...this.a)||null}async all(){return {results:sql.prepare(this.s).all(...this.a)}}async run(){return {meta:{changes:sql.prepare(this.s).run(...this.a).changes}}}}
 const env={DB:{prepare:s=>new Q(s),batch:async commands=>{sql.exec('BEGIN');try{const out=[];for(const item of commands)out.push(await item.run());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}},MUSIC:{get:async()=>null,put:async()=>{},delete:async()=>{},list:async()=>({objects:[]})},ASSETS:{fetch:async()=>new Response('missing',{status:404})}};
 const req=async(method,path,body,token='')=>{
   const response=await worker.fetch(new Request('https://wasp.test'+path,{method,headers:{...(token?{cookie:'sid='+token}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined}),env,{waitUntil:()=>{}});
   return {status:response.status,data:await response.json().catch(()=>null)};
 };
 try{
   await req('GET','/api/tracks');
   const token='e20eb6a9-7a8f-4ed6-b39d-a3a87ae58549';
   const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token)))).map(x=>x.toString(16).padStart(2,'0')).join('');
   sql.prepare('INSERT INTO sessions(token,expires,role) VALUES(?,?,?)').run(digest,Date.now()+86400000,'admin');
   assert.equal((await req('POST','/api/admin/music-folders/refresh',{path:'/music'})).status,403);
   assert.equal((await req('POST','/api/admin/music-folders/refresh',{path:'/music'},token)).status,404);
   env.SCANNER_SECRET='unit-test-scanner-secret';env.WASP_RUNTIME='docker';
   let called=0;const fetchBefore=globalThis.fetch;
   globalThis.fetch=async (url,options)=>{
     called++;assert.equal(url,'http://127.0.0.1:8788/_internal/music-folders/refresh');
     assert.equal(options.method,'POST');assert.equal(options.headers['x-scanner-secret'],env.SCANNER_SECRET);
     assert.deepEqual(JSON.parse(options.body),{path:'/music'});
     return new Response(JSON.stringify({ok:true,path:'/music'}),{status:202,headers:{'content-type':'application/json'}});
   };
   try{
     const result=await req('POST','/api/admin/music-folders/refresh',{path:'/music'},token);
     assert.equal(result.status,202);assert.deepEqual(result.data,{ok:true,path:'/music'});assert.equal(called,1);
     assert.equal((await req('GET','/api/admin/music-folders/refresh',undefined,token)).status,405);
   }finally{globalThis.fetch=fetchBefore;}
 }finally{sql.close();}
});
