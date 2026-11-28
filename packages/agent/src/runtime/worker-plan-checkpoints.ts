/** Bounded restart checkpoints for cooperative worker plans (enabled by default).
 *
 * No raw coordinator/claim keys, claim hashes, worker identities, submitted
 * patches, source content, tool arguments or model transcripts are stored.
 * A SHA-256 VERIFIER for the high-entropy coordinator key is kept so the
 * original coordinator can explicitly authorize resumption/cancellation.
 * Restored plans must be reviewed and validated before any new work.
 */
import path from 'node:path';
import {workerCheckpointStore} from './bounded-local-store.js';
import {enabledByDefault} from './feature-defaults.js';

const MAX_FILE_BYTES=512*1024,MAX_PLANS=4,TTL_MS=7*24*60*60*1000;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH=/^[a-f0-9]{64}$/i;

export const workerPlanCheckpointsEnabled=()=>enabledByDefault('BRC_WORKER_PLAN_PERSIST');
export interface WorkerPlanCheckpoint {
  version:1;id:string;root:string;goal:string;
  mode:'native_workers'|'parallel_tools'|'single';
  maxWorkers:number;coordinatorHash:string;
  state:'active'|'needs_review'|'finished'|'cancelled';
  createdAt:number;touchedAt:number;revision:number;
  requiredChecks:string[];
  tasks:Array<{
    id:string;goal:string;scope:Array<{relative:string;canonical:string;key:string;directory:boolean}>;
    dependsOn:string[];readOnly:boolean;priority?:number;supersedes?:string[];state:'queued'|'applied'|'cancelled';generation:number;
  }>;
  baseline:[string,string][];
  appliedHashes:[string,string][];
}
const str=(s:unknown,n:number):s is string=>typeof s==='string'&&s.length>0&&s.length<=n;
function valid(v:unknown):v is WorkerPlanCheckpoint{
 if(!v||typeof v!=='object')return false;
 const a=v as Partial<WorkerPlanCheckpoint>;
 return a.version===1&&str(a.id,40)&&UUID.test(a.id)&&str(a.root,2048)&&path.isAbsolute(a.root)
  &&str(a.goal,2000)&&['native_workers','parallel_tools','single'].includes(String(a.mode))
  &&Number.isInteger(a.maxWorkers)&&a.maxWorkers!>=1&&a.maxWorkers!<=10
  &&str(a.coordinatorHash,64)&&HASH.test(a.coordinatorHash)
  &&['active','needs_review','finished','cancelled'].includes(String(a.state))
  &&typeof a.createdAt==='number'&&Number.isFinite(a.createdAt)
  &&typeof a.touchedAt==='number'&&Number.isFinite(a.touchedAt)
  &&Number.isInteger(a.revision)&&a.revision!>=1
  &&Array.isArray(a.requiredChecks)&&a.requiredChecks.length<=5
  &&a.requiredChecks.every(x=>str(x,100))
  &&Array.isArray(a.tasks)&&a.tasks.length>=1&&a.tasks.length<=32
  &&a.tasks.every(t=>str(t.id,64)&&str(t.goal,2000)&&Array.isArray(t.scope)
   &&t.scope.length>=1&&t.scope.length<=16
   &&t.scope.every(s=>str(s.relative,500)&&str(s.canonical,2048)&&path.isAbsolute(s.canonical)
    &&str(s.key,2048)&&typeof s.directory==='boolean')
   &&Array.isArray(t.dependsOn)&&t.dependsOn.length<=31&&t.dependsOn.every(x=>str(x,64))
   &&typeof t.readOnly==='boolean'
   &&(t.priority===undefined||(Number.isInteger(t.priority)&&t.priority>=0&&t.priority<=100))
   &&(t.supersedes===undefined||(Array.isArray(t.supersedes)&&t.supersedes.length<=31&&t.supersedes.every(x=>str(x,64))))
   &&['queued','applied','cancelled'].includes(t.state)
   &&Number.isInteger(t.generation)&&t.generation>=0)
  &&Array.isArray(a.baseline)&&a.baseline.length<=20000
  &&a.baseline.every(pair=>Array.isArray(pair)&&pair.length===2&&str(pair[0],500)&&str(pair[1],64)&&HASH.test(pair[1]))
  &&Array.isArray(a.appliedHashes)&&a.appliedHashes.length<=512
  &&a.appliedHashes.every(pair=>Array.isArray(pair)&&pair.length===2&&str(pair[0],500)&&str(pair[1],64)&&HASH.test(pair[1]));
}
export async function saveWorkerPlanCheckpoint(value:WorkerPlanCheckpoint):Promise<boolean>{
 if(!workerPlanCheckpointsEnabled()||!valid(value))return false;
 try{await workerCheckpointStore.put('checkpoint',value.id,value,{keep:MAX_PLANS,skipIdentical:value.state==='active'||value.state==='needs_review'});return true;}
 catch{return false;}
}
export async function loadWorkerPlanCheckpoints():Promise<WorkerPlanCheckpoint[]>{
 if(!workerPlanCheckpointsEnabled())return [];
 try{
  const rows=await workerCheckpointStore.listAccountedMetadata('checkpoint',48),found:WorkerPlanCheckpoint[]=[];
  for(const row of rows){
   try{const snap=await workerCheckpointStore.getSnapshot<WorkerPlanCheckpoint>('checkpoint',row.id);
    if(snap&&valid(snap.value)&&snap.value.id===row.id&&Date.now()-snap.value.touchedAt<=TTL_MS)found.push(snap.value);}
   catch{}
  }
  return found.sort((a,b)=>b.touchedAt-a.touchedAt).slice(0,MAX_PLANS);
 }catch{return [];}
}
export async function deleteWorkerPlanCheckpoint(id:string):Promise<void>{
 if(!workerPlanCheckpointsEnabled()||!UUID.test(id))return;
 try{await workerCheckpointStore.remove('checkpoint',id);}catch{}
}
export const workerPlanCheckpointStatus=()=>({
 enabled:workerPlanCheckpointsEnabled(),maxPlans:MAX_PLANS,maxFileBytes:MAX_FILE_BYTES,
 storage:workerCheckpointStore.telemetry(),retentionDays:7,rawKeysStored:false,claimHashesStored:false,patchPayloadsStored:false,
 coordinatorKeyVerifierStored:true,automaticallyResumesWork:false
});
