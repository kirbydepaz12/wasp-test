// WASP v18.4: deliberate deletion of exact duplicates from explicitly writable
// Docker folder mounts. The default /music mount is NEVER a deletion target.
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
const validSha=v=>/^[0-9a-f]{64}$/.test(String(v||''));
export function allowedDuplicateRoots(raw=''){
 return [...new Set(String(raw).split(',').map(x=>x.trim()).filter(x=>/^\/(?:music[\w-]*|dmx-(?:auto|manual))$/.test(x)&&x!=='/music'))];
}
export function rootForFile(full,roots){
 if(typeof full!=='string'||!path.posix.isAbsolute(full))return '';
 return roots.find(root=>full.startsWith(root+'/')&&!full.includes('/../')&&!full.includes('/./'))||'';
}
async function verifiedHash(full,sha,{root}={}){
 const stat=await fs.lstat(full);
 if(!stat.isFile()||stat.isSymbolicLink())throw Error('Not a regular audio file.');
 if(root){
  const mounted=await fs.realpath(root);
  if(mounted!==root)throw Error('Mount is a symlink.');
  const real=await fs.realpath(full);
  if(real!==full||!real.startsWith(root+'/'))throw Error('File resolves outside the mounted folder.');
 }
 const hash=crypto.createHash('sha256');
 for await(const chunk of createReadStream(full))hash.update(chunk);
 return {sha:hash.digest('hex'),stat};
}
let busy=false;
export async function deleteVerifiedFolderDuplicate(payload,{roots=allowedDuplicateRoots(process.env.WASP_DUPLICATE_WRITABLE_ROOTS)}={}){
 if(busy)throw Error('Duplicate cleanup is already active.');
 busy=true;
 try {
  const {full,sha,size,alternatePaths=[],uploadSurvives=false}=payload||{};
  if(!validSha(sha)||!Number.isSafeInteger(size)||size<1||!Array.isArray(alternatePaths)||alternatePaths.length>32)
    throw Error('Invalid duplicate request.');
  const root=rootForFile(full,roots);
  if(!root||!/^.+\.(?:mp3|flac|m4a|mp4|ogg|opus|wav|aac)$/i.test(full))throw Error('This folder is not authorized for deletion.');
  const live=await verifiedHash(full,sha,{root});
  if(live.sha!==sha||live.stat.size!==size)throw Error('File changed since its SHA-256 scan. Refresh duplicates.');
  // A live independently stored upload or a SHA-verified DIFFERENT file must
  // survive. Database rows alone cannot establish the last-copy guarantee.
  let surviving=uploadSurvives===true,survivingPath='';
  if(!surviving){
   for(const alt of alternatePaths){
    const altRoot=rootForFile(alt,[...roots,'/music']);
    if(alt===full||!altRoot)continue;
    try{if((await verifiedHash(alt,sha,{root:altRoot})).sha===sha){surviving=true;survivingPath=alt;break;}}catch{}
   }
  }
  if(!surviving)throw Error('No verified surviving duplicate. Last copy protected.');
  await fs.unlink(full);
  return {ok:true,path:full,survivingPath,uploadSurvives:surviving&&!survivingPath};
 }finally{busy=false;}
}
