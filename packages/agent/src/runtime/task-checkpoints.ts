/** Durable metadata-only coding-session checkpoints.
 * Stores goals/scopes and source hashes, never tool transcripts or file content.
 * Activated for explicit coding_session workflows; BRC_TASK_PERSIST=0 opts out.
 */
import path from 'node:path';
import {taskCheckpointStore} from './bounded-local-store.js';

const MAX_SESSIONS=8;
const TTL_MS=7*24*60*60*1000;
const ID=/^[0-9a-f]{8}-[0-9a-f-]{27,50}$/i;

export type TaskCheckpointEvent='started'|'verification_passed'|'verification_failed'|'finished'|'resumed';
export interface TaskCheckpoint {
 version:1;
 id:string;
 root:string;
 goal:string;
 scope:string[];
 requiredChecks:string[];
 baseline:[string,string][];
 state:'active'|'verified'|'finished';
 touchedAt:number;
 events:{at:number;type:TaskCheckpointEvent}[];
}
export const checkpointEnabled=()=>process.env.BRC_TASK_PERSIST!=='0';


function valid(value:unknown):value is TaskCheckpoint {
 if(!value || typeof value!=='object')return false;
 const v=value as Partial<TaskCheckpoint>;
 return v.version===1 && typeof v.id==='string' && ID.test(v.id)
  && typeof v.root==='string' && path.isAbsolute(v.root) && v.root.length<2048
  && typeof v.goal==='string' && v.goal.length<=2048
  && Array.isArray(v.scope) && v.scope.length<=100 && v.scope.every(s=>typeof s==='string' && s.length<=500)
  && Array.isArray(v.requiredChecks) && v.requiredChecks.length<=50 && v.requiredChecks.every(s=>typeof s==='string'&&s.length<150)
  && Array.isArray(v.baseline) && v.baseline.length<=2500
  && v.baseline.every(row=>Array.isArray(row)&&row.length===2&&typeof row[0]==='string'&&row[0].length<1024&&typeof row[1]==='string'&&/^[0-9a-f]{64}$/i.test(row[1]))
  && ['active','verified','finished'].includes(String(v.state))
  && typeof v.touchedAt==='number'&&Number.isFinite(v.touchedAt)
  && Array.isArray(v.events)&&v.events.length<=32;
}

export async function saveTaskCheckpoint(data:TaskCheckpoint):Promise<boolean>{
 if(!checkpointEnabled()||!valid(data))return false;
 try{await taskCheckpointStore.put('checkpoint',data.id,data,{keep:MAX_SESSIONS,skipIdentical:data.state==='active'});return true;}
 catch{return false;}
}
export async function loadTaskCheckpoints():Promise<TaskCheckpoint[]>{
 if(!checkpointEnabled())return [];
 try{
  const rows=await taskCheckpointStore.listAccountedMetadata('checkpoint',MAX_SESSIONS*2),found:TaskCheckpoint[]=[];
  for(const row of rows){
   try{const snap=await taskCheckpointStore.getSnapshot<TaskCheckpoint>('checkpoint',row.id);
    if(snap&&valid(snap.value)&&snap.value.id===row.id&&Date.now()-snap.value.touchedAt<=TTL_MS)found.push(snap.value);}
   catch{}
  }
  return found.sort((a,b)=>b.touchedAt-a.touchedAt).slice(0,MAX_SESSIONS);
 }catch{return [];}
}
export async function deleteTaskCheckpoint(id:string):Promise<void>{
 if(!checkpointEnabled()||!ID.test(id))return;
 try{await taskCheckpointStore.remove('checkpoint',id);}catch{}
}
export const taskCheckpointStatus=()=>taskCheckpointStore.telemetry();
