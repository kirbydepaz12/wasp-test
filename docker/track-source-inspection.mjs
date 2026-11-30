// Local, read-only inspection of scanner-owned folder records.
// Caller must resolve track IDs from its trusted in-memory catalogue; never
// accept an arbitrary caller-provided path for filesystem access.
import fs from 'node:fs';
import crypto from 'node:crypto';

export async function inspectIndexedFile(entry){
  if(!entry||typeof entry.path!=='string')return {available:false,status:'not-indexed'};
  try{
    const stat=await fs.promises.lstat(entry.path);
    const available=stat.isFile()&&!stat.isSymbolicLink()&&stat.size===entry.size;
    return {available,path:entry.path,size:stat.size,status:available?'available':'changed-or-unsafe'};
  }catch{return {available:false,path:entry.path,status:'missing'};}
}

export async function verifySurvivingBytes(entry,expectedSha){
  if(!entry||typeof expectedSha!=='string'||!/^[a-f0-9]{64}$/.test(expectedSha))return false;
  const state=await inspectIndexedFile(entry);
  if(!state.available)return false;
  const h=crypto.createHash('sha256');
  try{
    for await(const chunk of fs.createReadStream(entry.path,{highWaterMark:1024*1024}))h.update(chunk);
    return h.digest('hex')===expectedSha;
  }catch{return false;}
}
