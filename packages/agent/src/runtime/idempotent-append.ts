/**
 * Bounded, restart-safe append reconciliation.
 * No source content is stored in receipts: only hashes, path digest and byte counts.
 * A pending receipt is resolved against the full resulting file hash.
 * Any third-party change returns APPEND_OUTCOME_UNCERTAIN, never blind replay.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {appendReceiptStore} from './bounded-local-store.js';
import {checkCancelled} from '../context.js';
import {homeDir} from '../transport/pairing.js';
import {atomicWrite,readBounded,sha256} from './file-safety.js';
import {validatePath} from '../core/tools/filesystem.js';
import {AgentError} from './errors.js';
const MAX_FILE=8*1024*1024,MAX_CHUNK=1024*1024,MAX_RECEIPTS=128;
const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;
type Receipt={version:1;id:string;pathHash:string;chunkHash:string;expectedBefore:string;
 afterHash:string;createdAt:number;state:'planned'|'settled'};
const hash=(x:string)=>createHash('sha256').update(x).digest('hex');
const folder=()=>path.join(homeDir(),'append-receipts');
const fileFor=(id:string)=>path.join(folder(),hash(id)+'.json');
let lane:Promise<unknown>=Promise.resolve();
function validReceipt(r:Receipt,id:string){
 return !!r&&r.version===1&&r.id===id&&['planned','settled'].includes(r.state)&&Number.isFinite(r.createdAt)&&
  [r.pathHash,r.chunkHash,r.expectedBefore,r.afterHash].every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/i.test(s));
}
async function durableReceipt(id:string,row:Receipt,expectedRevision:string|null){
 try{return (await appendReceiptStore.put('receipt',hash(id),row,{keep:MAX_RECEIPTS,expectedRevision})).metadata.signature;}
 catch(error){throw new AgentError('APPEND_JOURNAL_UNAVAILABLE','Append receipt could not be durably published. Inspect existing outcome before retrying.');}
}
async function previous(id:string):Promise<{row:Receipt;revision:string}|null>{
 try{
  if(!await appendReceiptStore.exists()){
   const folderStat=await fs.lstat(folder()).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
   if(folderStat)throw Error('unsafe append directory');return null;
  }
  const snap=await appendReceiptStore.getSnapshot<Receipt>('receipt',hash(id));
  if(!snap){
   const stat=await fs.lstat(fileFor(id)).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
   if(stat)throw Error('unreadable receipt');return null;
  }
  if(!validReceipt(snap.value,id))throw Error('corrupt receipt');
  return {row:snap.value,revision:snap.metadata.signature};
 }catch{throw new AgentError('APPEND_OUTCOME_UNCERTAIN','Append receipt is unreadable. Inspect the file manually; no append was attempted.');}
}
async function settle(id:string,row:Receipt,revision:string){
 try{await durableReceipt(id,{...row,state:'settled'},revision);}
 catch(error){
  const current=await previous(id);
  if(!current||current.row.state!=='settled'||current.row.pathHash!==row.pathHash||current.row.chunkHash!==row.chunkHash||
    current.row.expectedBefore!==row.expectedBefore||current.row.afterHash!==row.afterHash)throw error;
 }
}
/** Hard-link publication is exclusive (unlike rename over an absent target).
 * On a filesystem without hard links, fail closed instead of overwriting. */
async function createExclusive(file:string,data:Buffer){
 const temp=path.join(path.dirname(file),'.'+path.basename(file)+'.brc-'+randomUUID()+'.tmp');
 try{
  checkCancelled();
  const fd=await fs.open(temp,'wx',0o600);
  try{await fd.writeFile(data);await fd.sync();}finally{await fd.close();}
  checkCancelled();
  if(await validatePath(file)!==file)throw new AgentError('PATH_CHANGED','Append target changed before creation.');
  try{await fs.link(temp,file);}
  catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')throw new AgentError('FILE_CONFLICT','Another writer created the destination. No append was attempted.');throw new AgentError('ATOMIC_CREATE_UNAVAILABLE','Exclusive file creation failed. No overwrite fallback was attempted.');}
 }finally{await fs.unlink(temp).catch(()=>{});}
}
export interface AppendOutcome{alreadyApplied:boolean;bytesWritten:number;beforeSha256:string;afterSha256:string;appendId:string;retentionDays:number}
async function doAppend(dest:string,content:string,id:string,expected?:string):Promise<AppendOutcome>{
 if(!ID.test(id))throw new AgentError('INVALID_ARGUMENT','append_id must contain 16-128 alphanumeric, underscore or hyphen characters.');
 const valid=await validatePath(dest);
 await fs.mkdir(path.dirname(valid),{recursive:true});
 if(await validatePath(dest)!==valid)throw new AgentError('PATH_CHANGED',
   'Append target resolved to a different path after preparing its parent. No bytes were written.');
 const chunkBytes=Buffer.byteLength(content,'utf8');
 if(chunkBytes>MAX_CHUNK)throw new AgentError('WRITE_SIZE_LIMIT','Append exceeds the 1 MiB per-call limit.');
 const prior=await previous(id),existing=prior?.row;
 let revision=prior?.revision??null;
 const pathHash=hash(valid),chunkHash=hash(content);
 if(existing&&(existing.pathHash!==pathHash||existing.chunkHash!==chunkHash||
    (expected && existing.expectedBefore!==expected)))
  throw new AgentError('APPEND_ID_REUSED','append_id was already used with different path/content/precondition; no file changed.');
 let before:Buffer,wasAbsent=false;
 try{before=await readBounded(valid,MAX_FILE);}catch(e){
  if((e as NodeJS.ErrnoException).code==='ENOENT'){before=Buffer.alloc(0);wasAbsent=true;}
  else throw e;
 }
 const actual=sha256(before);
 const ok=(row:Receipt,alreadyApplied:boolean):AppendOutcome=>({
  alreadyApplied,bytesWritten:alreadyApplied?0:chunkBytes,beforeSha256:row.expectedBefore,
  afterSha256:row.afterHash,appendId:id,retentionDays:7
 });
 if(existing){
  if(actual===existing.afterHash){
   if(existing.state!=='settled')await settle(id,existing,revision!);
   return ok(existing,true);
  }
  if(existing.state==='settled'||actual!==existing.expectedBefore)
   throw new AgentError('APPEND_OUTCOME_UNCERTAIN','The file no longer matches either pre-append or post-append digest. An earlier append may have succeeded and the file changed afterward. No replay was attempted.');
 }else if(expected&&expected.toLowerCase()!==actual)
  throw new AgentError('FILE_CONFLICT','The expected_sha256 does not match the current file. No append occurred.');
 if(before.length+chunkBytes>MAX_FILE)
  throw new AgentError('APPEND_FILE_TOO_LARGE','Idempotent append is limited to an 8 MiB complete file to keep RAM bounded. Use ordinary append with external reconciliation for larger files.');
 const next=Buffer.concat([before,Buffer.from(content,'utf8')]);
 const row=existing??{version:1 as const,id,pathHash,chunkHash,expectedBefore:actual,
  afterHash:sha256(next),createdAt:Date.now(),state:'planned' as const};
 if(existing&&sha256(next)!==existing.afterHash)throw new AgentError('APPEND_OUTCOME_UNCERTAIN','Stored append digest does not match the proposed result. No write was attempted.');
 if(!existing)revision=await durableReceipt(id,row,null);
 // atomicWrite stages the whole bounded target and publishes it via rename.
 // If publication completed but the acknowledgement was lost, replay verifies
 // afterHash and returns alreadyApplied without writing again.
 if(wasAbsent)await createExclusive(valid,next);
 else await atomicWrite(valid,next,actual);
 await settle(id,row,revision!);
 return ok(row,false);
}
export async function idempotentAppend(dest:string,content:string,id:string,expected?:string):Promise<AppendOutcome>{
 const prev=lane.catch(()=>{});
 let release!:()=>void;
 const current=new Promise<void>(r=>{release=r;});
 lane=current;
 await prev;
 try{return await doAppend(dest,content,id,expected);}
 finally{release();}
}
