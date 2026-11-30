import test from 'node:test';
import assert from 'node:assert/strict';
import {validMusicRoot,optionalDmxDownloadsRoot} from '../docker/music-folders.mjs';
import {allowedDuplicateRoots} from '../docker/duplicate-cleanup.mjs';
import {readFile} from 'node:fs/promises';

test('optional DMX-WASP path is a read-only scanner root, not a deletion target',()=>{
 assert.equal(validMusicRoot('/dmx-wasp-downloads'),'/dmx-wasp-downloads');
 assert.equal(validMusicRoot('/dmx-wasp-downloads/.secrets'),'');
 assert.equal(validMusicRoot('/DATA/AppData/other-app/downloads'),'');
 assert.deepEqual(allowedDuplicateRoots('/dmx-wasp-downloads,/music,/music-cloud'),['/music-cloud']);
});

test('auto discover requires an actual bind mount and rejects symlinks',async()=>{
 const folder='/dmx-wasp-downloads';
 const mountinfo=`50 40 8:12 / ${folder} rw,relatime - ext4 /dev/sdb rw\n`;
 const fsApi={
  lstat:async p=>({isDirectory:()=>p===folder,isSymbolicLink:()=>false}),
  realpath:async p=>p,
  readFile:async()=>mountinfo,
  readdir:async()=>[],
 };
 assert.equal(await optionalDmxDownloadsRoot({fsApi}),folder);
 assert.equal(await optionalDmxDownloadsRoot({fsApi:{...fsApi,readFile:async()=>''}}),'');
 assert.equal(await optionalDmxDownloadsRoot({fsApi:{...fsApi,lstat:async()=>({isDirectory:()=>true,isSymbolicLink:()=>true})}}),'');
 assert.equal(await optionalDmxDownloadsRoot({fsApi:{...fsApi,realpath:async()=>'/tmp/elsewhere'}}),'');
});

test('disabled duplicate control includes a visible, escaped reason',async()=>{
 const ui=await readFile(new URL('../public/admin.js',import.meta.url),'utf8');
 assert.match(ui,/Deletion is not eligible for this file/);
 assert.match(ui,/esc\(item\.reason/);
 const index=await readFile(new URL('../src/index.js',import.meta.url),'utf8');
 assert.match(index,/WASP_DUPLICATE_WRITABLE_ROOTS/);
 assert.match(index,/listening history/);
});
