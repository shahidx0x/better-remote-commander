/**
 * Durable, metadata-only receipts for mutations. They describe what BRC
 * observed; they are NOT an exactly-once executor and never replay actions.
 * A receipt left "started" after a crash must be treated as uncertain.
 *
 * Enabled by default; BRC_OPERATION_RECEIPTS=0 disables it. Max 128 records and 1 MiB on disk.
 * No arguments, command text, source, file paths or results are persisted.
 */
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {mutationReceiptStore} from './bounded-local-store.js';
import {AgentError} from './errors.js';
import {enabledByDefault} from './feature-defaults.js';

const MAX_FILES=128,MAX_TOTAL=1024*1024,TTL_MS=7*24*60*60_000;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const mutationReceiptsEnabled=()=>enabledByDefault('BRC_OPERATION_RECEIPTS');

export type MutationOutcome='started'|'returned_success'|'reported_failure'|'uncertain';
export interface MutationReceipt {
  version:1;
  id:string; // SHA-256 of call id, never an arbitrary path
  tool:string;
  at:number;
  finishedAt?:number;
  outcome:MutationOutcome;
  targets:string[]; // SHA-256 of canonical path, never the raw paths
  before?:string[];
  after?:string[];
  errorCode?:string;
}
const boundedCode=(s:string)=>s.replace(/[^a-z0-9_-]/gi,'_').slice(0,48);
async function fingerprint(paths:string[]):Promise<string[]>{
  const result:string[]=[];
  for(const p of paths.slice(0,6)){
    let handle:Awaited<ReturnType<typeof fs.open>>|undefined;
    try{
      const link=await fs.lstat(p);
      if(!link.isFile()||link.isSymbolicLink()){result.push('not_regular_file');continue;}
      if(link.size>1024*1024){result.push('too_large_to_hash');continue;}
      handle=await fs.open(p,'r');
      const st=await handle.stat();
      if(!st.isFile()||st.size>1024*1024){result.push('too_large_to_hash');continue;}
      const identity=(s:import('node:fs').Stats)=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.birthtimeMs].join(':');
      if(identity(link)!==identity(st)){result.push('changed_during_fingerprint');continue;}
      // Read from the open descriptor with a hard allocation bound, even if
      // another process grows the file after its first stat.
      const bytes=Buffer.alloc(st.size);
      let n=0;
      while(n<st.size){
        const got=await handle.read(bytes,n,st.size-n,n);
        if(!got.bytesRead)break;
        n+=got.bytesRead;
      }
      const after=await handle.stat();
      if(n!==st.size||identity(after)!==identity(st)||identity(await fs.lstat(p))!==identity(st)){result.push('changed_during_fingerprint');continue;}
      result.push(createHash('sha256').update(bytes).digest('hex'));
    }catch(e){
      result.push((e as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unavailable');
    }finally{await handle?.close().catch(()=>{});}
  }
  return result;
}
function valid(input:unknown):input is MutationReceipt{
  if(!input||typeof input!=='object')return false;
  const r=input as Partial<MutationReceipt>;
  return r.version===1&&typeof r.id==='string'&&/^[a-f0-9]{64}$/.test(r.id)
    &&typeof r.tool==='string'&&r.tool.length<=80
    &&typeof r.at==='number'&&Number.isFinite(r.at)
    &&['started','returned_success','reported_failure','uncertain'].includes(String(r.outcome))
    &&Array.isArray(r.targets)&&r.targets.length<=6&&r.targets.every(p=>typeof p==='string'&&/^[0-9a-f]{64}$/.test(p));
}
async function writeReceipt(r:MutationReceipt):Promise<boolean>{
 if(!valid(r))return false;
 try{
  await mutationReceiptStore.put('receipt',r.id,r,{keep:MAX_FILES,expectedRevision:null});
  return true;
 }catch{return false;}
}
async function mergeSettlement(original:MutationReceipt,updated:MutationReceipt){
 for(let attempt=0;attempt<4;attempt++){
  try{
   const snap=await mutationReceiptStore.getSnapshot<MutationReceipt>('receipt',original.id);
   if(!snap||!valid(snap.value)||snap.value.id!==original.id||snap.value.at!==original.at||snap.value.tool!==original.tool)return null;
   if(snap.value.outcome!=='started')return snap.value; // first durable outcome wins
   await mutationReceiptStore.put('receipt',updated.id,updated,{keep:MAX_FILES,expectedRevision:snap.metadata.signature});
   return updated;
  }catch(error){if(error instanceof AgentError&&error.code==='LOCAL_STORE_REVISION_CONFLICT')continue;return null;}
 }
 return null;
}
/** Call AFTER authorization and inside file locks, BEFORE first side effect. */
export async function beginMutationReceipt(
  callId:string,tool:string,paths:string[]
):Promise<MutationReceipt|null>{
  if(!mutationReceiptsEnabled())return null;
  const targets=paths.slice(0,6).map(hash);
  const receipt:MutationReceipt={
    version:1,id:hash(callId+':'+tool),tool:boundedCode(tool),
    at:Date.now(),outcome:'started',targets,before:await fingerprint(paths)
  };
  return await writeReceipt(receipt)?receipt:null;
}
export async function settleMutationReceipt(
  receipt:MutationReceipt|null,paths:string[],outcome:Exclude<MutationOutcome,'started'>,
  errorCode?:string
):Promise<MutationReceipt|null>{
  if(!receipt)return null;
  const updated:MutationReceipt={...receipt,outcome,finishedAt:Date.now(),
    after:await fingerprint(paths),
    ...(errorCode?{errorCode:boundedCode(errorCode)}:{})};
  // Only advertise a settled receipt if its publication succeeded.
  return await mergeSettlement(receipt,updated);
}
/** On restart, a started receipt can only be classified as uncertain.
 * Displaying an outcome NEVER triggers replay or system mutation. */
export async function recentMutationReceipts(limit=12):Promise<Array<MutationReceipt&{recoveredUncertain:boolean}>>{
  if(!mutationReceiptsEnabled())return [];
  try{
    const meta=await mutationReceiptStore.listMetadata('receipt',Math.min(MAX_FILES,Math.max(1,limit)));
    const items: Array<MutationReceipt&{recoveredUncertain:boolean}>=[];
    for(const entry of meta){
      if(Date.now()-entry.mtimeMs>TTL_MS)continue;
      try{
        const snap=await mutationReceiptStore.getSnapshot<MutationReceipt>('receipt',entry.id);
        const value=snap?.value;
        if(!valid(value)||entry.id!==value.id)continue;
        items.push({...value,outcome:value.outcome==='started'?'uncertain':value.outcome,
          recoveredUncertain:value.outcome==='started'});
      }catch{/* ignore inaccessible or corrupt records */}
    }
    return items;
  }catch{return [];}
}
export const mutationReceiptStatus=()=>({
  enabled:mutationReceiptsEnabled(),maxReceipts:MAX_FILES,maxBytes:MAX_TOTAL,
  storage:mutationReceiptStore.telemetry(),storesArguments:false,storesPaths:false,automaticReplay:false
});
