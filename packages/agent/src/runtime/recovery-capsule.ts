/** Durable recovery capsules. Disk is authoritative; cached metadata is
 * validated against current file identity and never authorizes replay. */
import path from 'node:path';
import {createHash} from 'node:crypto';
import {harnessStateStore,type LocalRecordMetadata} from './bounded-local-store.js';

const VERSION=1,TTL=24*60*60_000,MAX=64,HEARTBEAT_MS=5000;
const MAX_CACHE_ENTRIES=128,MAX_CACHE_BYTES=512*1024;
let skippedIdentical=0,metadataHits=0,lookupReads=0,lookupSkips=0,cacheBytes=0;
export type RecoveryStatus='running'|'pending'|'failed'|'cancelled'|'uncertain'|'completed';
export interface RecoveryCapsule{
 version:1;id:string;workflowId:string;executionId:string;status:RecoveryStatus;
 createdAt:number;updatedAt:number;projects:string[];touchedPaths:string[];pendingJobs:string[];
 lastSafeStep?:{index:number;tool:string;outcome:string};
 uncertainMutation?:{index:number;tool:string;code?:string};
 rollbackSnapshotIds:string[];
 verification:Array<{project:string;state:string;evidenceId?:string;verifiedAt?:number}>;
}
type CapsuleInput=Omit<RecoveryCapsule,'version'|'createdAt'|'updatedAt'>;
type Summary={signature:string;fingerprint:string;createdAt:number;updatedAt:number;projects:string[];status:RecoveryStatus;pendingJobs:number;rollbackSnapshots:number;bytes:number};
const cache=new Map<string,Summary>();
const lanes=new Map<string,Promise<void>>();
const statuses=new Set(['running','pending','failed','cancelled','uncertain','completed']);
let cacheRoot='';
function norm(p:string){const r=path.resolve(p);return process.platform==='win32'?r.toLowerCase():r;}
function syncRoot(){
 const root=harnessStateStore.root();
 if(root!==cacheRoot){clearRecoveryMetadataCache();cacheRoot=root;}
}
function forget(id:string){const old=cache.get(id);if(old){cacheBytes-=old.bytes;cache.delete(id);}}
export function clearRecoveryMetadataCache(){cache.clear();cacheBytes=0;}
function strings(v:unknown):v is string[]{return Array.isArray(v)&&v.every(s=>typeof s==='string');}
function valid(row:RecoveryCapsule|null|undefined,id:string):row is RecoveryCapsule{
 return !!row&&row.version===VERSION&&row.id===id&&typeof row.workflowId==='string'&&typeof row.executionId==='string'&&
  statuses.has(row.status)&&Number.isFinite(row.createdAt)&&Number.isFinite(row.updatedAt)&&
  strings(row.projects)&&strings(row.touchedPaths)&&strings(row.pendingJobs)&&strings(row.rollbackSnapshotIds)&&Array.isArray(row.verification);
}
function normalize(input:CapsuleInput){
 return {version:VERSION,id:input.id,workflowId:input.workflowId,executionId:input.executionId,status:input.status,
  projects:[...new Set(input.projects.map(norm))].slice(0,8),
  touchedPaths:[...new Set(input.touchedPaths)].slice(-32),pendingJobs:[...new Set(input.pendingJobs)].slice(-16),
  ...(input.lastSafeStep?{lastSafeStep:input.lastSafeStep}:{}),
  ...(input.uncertainMutation?{uncertainMutation:input.uncertainMutation}:{}),
  rollbackSnapshotIds:[...new Set(input.rollbackSnapshotIds)].slice(-8),verification:input.verification.slice(0,8)};
}
function fingerprint(value:ReturnType<typeof normalize>){
 return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function remember(row:RecoveryCapsule,meta:LocalRecordMetadata,digest?:string){
 forget(row.id);
 const bytes=512+2*(row.id.length+meta.signature.length+row.projects.reduce((n,p)=>n+p.length,0));
 if(bytes>MAX_CACHE_BYTES/4)return;
 const summary:Summary={signature:meta.signature,fingerprint:digest??fingerprint(normalize(row)),createdAt:row.createdAt,updatedAt:row.updatedAt,
  projects:[...row.projects],status:row.status,pendingJobs:row.pendingJobs.length,rollbackSnapshots:row.rollbackSnapshotIds.length,bytes};
 cache.set(row.id,summary);cacheBytes+=bytes;
 while(cache.size>MAX_CACHE_ENTRIES||cacheBytes>MAX_CACHE_BYTES)forget(cache.keys().next().value!);
}
function cached(meta:LocalRecordMetadata){
 const summary=cache.get(meta.id);
 if(!summary)return undefined;
 if(summary.signature!==meta.signature){forget(meta.id);return undefined;}
 cache.delete(meta.id);cache.set(meta.id,summary);metadataHits++;
 return summary;
}
async function read(id:string){
 const snap=await harnessStateStore.getSnapshot<RecoveryCapsule>('recovery',id);
 if(!snap||!valid(snap.value,id)){forget(id);return null;}
 remember(snap.value,snap.metadata);
 return snap;
}
async function inLane<T>(id:string,fn:()=>Promise<T>):Promise<T>{
 const key=harnessStateStore.root()+'\0'+id,prior=lanes.get(key)??Promise.resolve();
 const run=prior.catch(()=>{}).then(fn),tail=run.then(()=>{},()=>{});
 lanes.set(key,tail);
 try{return await run;}finally{if(lanes.get(key)===tail)lanes.delete(key);}
}
export async function checkpointRecoveryCapsule(input:CapsuleInput){
 return inLane(input.id,async()=>{
  syncRoot();
  const body=normalize(input),digest=fingerprint(body);
  let previous:Summary|undefined;
  if(cache.has(input.id)){
   const meta=await harnessStateStore.getMetadata('recovery',input.id);
   if(meta)previous=cached(meta);else forget(input.id);
  }
  if(!previous){
   const snap=await read(input.id);
   if(snap)previous=cache.get(input.id)??{signature:snap.metadata.signature,fingerprint:fingerprint(normalize(snap.value)),createdAt:snap.value.createdAt,updatedAt:snap.value.updatedAt,projects:snap.value.projects,status:snap.value.status,pendingJobs:snap.value.pendingJobs.length,rollbackSnapshots:snap.value.rollbackSnapshotIds.length,bytes:0};
  }
  const now=Date.now();
  // Critical transitions always publish. Ordinary unchanged checkpoints
  // skip body reads and timestamp writes only after fresh identity checks.
  if(previous&&body.status==='running'&&!body.uncertainMutation&&!body.pendingJobs.length&&
    now>=previous.updatedAt&&now-previous.updatedAt<HEARTBEAT_MS&&previous.fingerprint===digest){
   skippedIdentical++;
   return {...body,createdAt:previous.createdAt,updatedAt:previous.updatedAt} as RecoveryCapsule;
  }
  const row={...body,createdAt:previous?.createdAt??now,updatedAt:now} as RecoveryCapsule;
  const published=await harnessStateStore.put('recovery',row.id,row,{keep:MAX,expectedRevision:previous?.signature??null});
  remember(row,published.metadata,digest);
  return row;
 });
}
function relevant(row:{projects:string[];updatedAt:number;status:RecoveryStatus},project:string,now:number){
 return now-row.updatedAt<TTL&&row.projects.includes(project)&&row.status!=='completed';
}
export async function latestRecoveryCapsule(project:string,excludeId?:string){
 syncRoot();
 const key=norm(project),now=Date.now();
 const entries=await harnessStateStore.listMetadata('recovery',MAX);
 let row:RecoveryCapsule|undefined;
 for(const meta of entries){
  if(meta.id===excludeId)continue;
  const summary=cached(meta);
  if(summary&&!relevant(summary,key,now)){lookupSkips++;continue;}
  // The selected candidate is always read from disk. Cold/legacy records
  // are inspected in newest order and populate the same bounded index.
  lookupReads++;
  const snap=await read(meta.id);
  if(snap&&relevant(snap.value,key,now)){row=snap.value;break;}
 }
 if(!row)return null;
 return {id:row.id,workflowId:row.workflowId,executionId:row.executionId,status:row.status,updatedAt:row.updatedAt,
   lastSafeStep:row.lastSafeStep??null,uncertainMutation:row.uncertainMutation??null,
   pendingJobs:row.pendingJobs,touchedPaths:row.touchedPaths.slice(-16),rollbackSnapshotIds:row.rollbackSnapshotIds,
   verification:row.verification,
   guidance:row.uncertainMutation?'Inspect current effects before retrying the uncertain mutation.':
    row.pendingJobs.length?'Resume/query existing pending jobs; do not start duplicates.':
    'Resume from the last safe step only after checking current project state.'};
}
export function recoveryCheckpointPerformance(){return {skippedIdentical,heartbeatMs:HEARTBEAT_MS,metadataHits,lookupReads,lookupSkips,
 cachedEntries:cache.size,estimatedMetadataBytes:cacheBytes,maxEntries:MAX_CACHE_ENTRIES,maxMetadataBytes:MAX_CACHE_BYTES};}
export async function recoveryCapsuleStatus(){
 syncRoot();
 const entries=await harnessStateStore.listMetadata('recovery',12),now=Date.now();
 const recent=[];
 for(const meta of entries){
  let summary=cached(meta);
  if(!summary){const snap=await read(meta.id);if(!snap)continue;summary=cache.get(meta.id);
   if(!summary){const v=snap.value;recent.push({id:v.id,status:v.status,updatedAt:v.updatedAt,actionable:v.status!=='completed'&&now-v.updatedAt<TTL,projects:v.projects.length,pendingJobs:v.pendingJobs.length,rollbackSnapshots:v.rollbackSnapshotIds.length});continue;}}
  recent.push({id:meta.id,status:summary.status,updatedAt:summary.updatedAt,
   actionable:summary.status!=='completed'&&now-summary.updatedAt<TTL,projects:summary.projects.length,
   pendingJobs:summary.pendingJobs,rollbackSnapshots:summary.rollbackSnapshots});
 }
 return {ttlMs:TTL,max:MAX,...recoveryCheckpointPerformance(),recent,
   policy:'Metadata-only recovery context. Never automatically replays a mutation or creates a task plan.'};
}
