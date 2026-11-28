/** Bounded, metadata-only durable record of an actual remote tool call.
 *
 * Only for remotely dispatched, potentially side-effecting tools. Records do
 * not contain call IDs, client IDs, input arguments, paths, commands, outputs,
 * stack traces, credentials or full result payloads.
 *
 * A started record following a crash is UNCERTAIN, not a replay instruction.
 * A settled record proves the local handler returned, NOT that a relay/host
 * received or displayed its response. No auto-retry or exactly-once claims.
 */
import {createHash} from 'node:crypto';
import {callOutcomeStore} from './bounded-local-store.js';
import {AgentError} from './errors.js';
import {enabledByDefault} from './feature-defaults.js';

export type CallOutcome='started'|'returned_success'|'reported_failure'|'pending';
export interface CallOutcomeRecord{
 version:1;idHash:string;tool:string;startedAt:number;settledAt?:number;
 outcome:CallOutcome;durationMs?:number;errorCode?:string;
 /** BRC-owned background jobs spawned by this call, not source/command/output data. */
 jobIds?:string[];
 /** Positive relay acknowledgement after its DB commit, not ChatGPT display. */
 relayJournalConfirmed?:boolean;relayAcknowledgedAt?:number;
}
const FILES=128,RETAIN_MS=7*24*60*60_000,MAX_DISK_BYTES=512*1024;
const HASH=/^[0-9a-f]{64}$/;
const VALID_TOOL=/^[a-zA-Z0-9_-]{1,80}$/;
const JOB_ID=/^j[a-z0-9]{7,64}$/;
const MAX_JOB_LINKS=50;
const hash=(id:string)=>createHash('sha256').update(id).digest('hex');

export const callOutcomesEnabled=()=>enabledByDefault('BRC_CALL_OUTCOME_RECEIPTS');
const isValid=(r:unknown):r is CallOutcomeRecord=>{
 if(!r||typeof r!=='object')return false;
 const a=r as Partial<CallOutcomeRecord>;
 return a.version===1&&typeof a.idHash==='string'&&HASH.test(a.idHash)
  &&typeof a.tool==='string'&&VALID_TOOL.test(a.tool)
  &&typeof a.startedAt==='number'&&Number.isFinite(a.startedAt)&&a.startedAt>0
  &&['started','returned_success','reported_failure','pending'].includes(String(a.outcome))
  &&(a.settledAt===undefined||(Number.isFinite(a.settledAt)&&a.settledAt>=a.startedAt))
  &&(a.durationMs===undefined||(Number.isFinite(a.durationMs)&&a.durationMs>=0&&a.durationMs<=86_400_000))
  &&(a.errorCode===undefined||(typeof a.errorCode==='string'&&/^[A-Z0-9_]{1,64}$/.test(a.errorCode)))
  &&(a.jobIds===undefined||(Array.isArray(a.jobIds)&&a.jobIds.length<=MAX_JOB_LINKS
     &&a.jobIds.every(id=>typeof id==='string'&&JOB_ID.test(id))
     &&new Set(a.jobIds).size===a.jobIds.length))
  &&(a.relayJournalConfirmed===undefined||typeof a.relayJournalConfirmed==='boolean')
  &&(a.relayAcknowledgedAt===undefined||(Number.isFinite(a.relayAcknowledgedAt)&&a.relayAcknowledgedAt>=a.startedAt));
};
let lane:Promise<unknown>=Promise.resolve();
let writes=0,failedWrites=0,prunes=0,mergeConflicts=0;
const serial=<T>(fn:()=>Promise<T>):Promise<T>=>{
 const work=lane.catch(()=>{}).then(fn);
 lane=work.then(()=>{},()=>{});
 return work;
};
/** CAS merge retries only local metadata, never a tool or mutation. */
async function merge(id:string,change:(current:CallOutcomeRecord)=>CallOutcomeRecord|null):Promise<boolean>{
 if(!callOutcomesEnabled())return false;
 return serial(async()=>{
  for(let attempt=0;attempt<5;attempt++){
   try{
    const snap=await callOutcomeStore.getSnapshot<CallOutcomeRecord>('receipt',id);
    if(!snap||!isValid(snap.value)||snap.value.idHash!==id||Date.now()-snap.metadata.mtimeMs>RETAIN_MS)return false;
    const next=change(snap.value);
    if(!next||!isValid(next))return false;
    if(JSON.stringify(next)===JSON.stringify(snap.value))return true;
    const published=await callOutcomeStore.put('receipt',id,next,{keep:FILES,expectedRevision:snap.metadata.signature});
    writes++;prunes+=published.pruned;return true;
   }catch(error){
    if(error instanceof AgentError&&error.code==='LOCAL_STORE_REVISION_CONFLICT'){mergeConflicts++;continue;}
    failedWrites++;return false;
   }
  }
  failedWrites++;return false;
 });
}
export async function beginCallOutcome(callId:string,tool:string):Promise<CallOutcomeRecord|null>{
 if(!callOutcomesEnabled()||typeof callId!=='string'||callId.length<8||callId.length>100||!VALID_TOOL.test(tool))return null;
 const receipt:CallOutcomeRecord={version:1,idHash:hash(callId),tool,startedAt:Date.now(),outcome:'started'};
 return await serial(async()=>{
  try{
   const prior=await callOutcomeStore.getSnapshot<CallOutcomeRecord>('receipt',receipt.idHash);
   if(prior&&isValid(prior.value)&&Date.now()-prior.metadata.mtimeMs<=RETAIN_MS)
    throw new AgentError('DUPLICATE_CALL','A prior call receipt exists. Inspect the existing outcome; no call was replayed.');
   const published=await callOutcomeStore.put('receipt',receipt.idHash,receipt,{keep:FILES,expectedRevision:prior?.metadata.signature??null});
   writes++;prunes+=published.pruned;return receipt;
  }catch(error){
   if(error instanceof AgentError&&['DUPLICATE_CALL','LOCAL_STORE_REVISION_CONFLICT','LOCAL_STORE_BUSY','LOCAL_STORE_LEASE_LOST'].includes(error.code))
    throw new AgentError('DUPLICATE_CALL','A competing call receipt exists. No call was replayed.');
   failedWrites++;return null; // Retain existing best-effort policy on disk failure.
  }
 });
}
export async function settleCallOutcome(record:CallOutcomeRecord|null,
  value:{isError?:boolean;structuredContent?:Record<string,unknown>}|undefined,
  durationMs:number):Promise<void>{
 if(!record)return;
 const code=(value?.structuredContent?.error as {code?:unknown}|undefined)?.code;
 const errorCode=typeof code==='string'?code.replace(/[^A-Z0-9_]/gi,'_').toUpperCase().slice(0,64):undefined;
 const outcome:CallOutcome=value?.isError?'reported_failure':
  value?.structuredContent?.pending===true?'pending':'returned_success';
 const rawIds=[value?.structuredContent?.jobId,
   ...(Array.isArray(value?.structuredContent?.jobIds)?value.structuredContent.jobIds:[])];
 const reportedJobIds=rawIds.filter((id):id is string=>typeof id==='string'&&JOB_ID.test(id));
 await merge(record.idHash,current=>{
  // A different incarnation of the same call ID must not be overwritten.
  if(current.startedAt!==record.startedAt||current.tool!==record.tool)return null;
  const jobIds=[...new Set([...(current.jobIds??[]),...(record.jobIds??[]),...reportedJobIds])].slice(0,MAX_JOB_LINKS);
  // The first settled outcome is authoritative; repeat settlement only
  // contributes newly observed job links.
  if(current.outcome!=='started')return {...current,...(jobIds.length?{jobIds}:{})};
  return {...current,outcome,...(jobIds.length?{jobIds}:{}),settledAt:Math.max(current.startedAt,Date.now()),
   durationMs:Math.max(0,Math.min(86_400_000,Math.round(durationMs))),...(errorCode?{errorCode}:{})};
 });
}
/** Persist job references before dispatch, so a lost MCP reply does not hide the job ID.
 * Never persists command arguments or performs a retry. */
export async function linkCallJobs(callId:string,jobIds:string[]):Promise<boolean>{
 if(!callOutcomesEnabled()||typeof callId!=='string'||callId.length<8||callId.length>100||
    !Array.isArray(jobIds)||!jobIds.length||jobIds.length>MAX_JOB_LINKS||
    jobIds.some(id=>typeof id!=='string'||!JOB_ID.test(id)))return false;
 return merge(hash(callId),current=>{
  const combined=[...new Set([...(current.jobIds??[]),...jobIds])].slice(0,MAX_JOB_LINKS);
  return {...current,jobIds:combined};
 });
}
/** Called only after a relay result_ack received on the authorized WebSocket.
 * Idempotent, disk-only, and never modifies a project or replays a call. */
export async function acknowledgeCallOutcome(callId:string):Promise<boolean>{
 if(!callOutcomesEnabled()||typeof callId!=='string'||callId.length<8||callId.length>100)return false;
 return merge(hash(callId),row=>row.relayJournalConfirmed===true?row:
  {...row,relayJournalConfirmed:true,relayAcknowledgedAt:Math.max(row.startedAt,Date.now())});
}
export interface CallOutcomeLookup{
 found:boolean;outcome?:'uncertain'|'returned_success'|'reported_failure'|'pending';
 tool?:string;startedAt?:number;settledAt?:number;durationMs?:number;
 errorCode?:string;recoveredUncertain?:boolean;jobIds?:string[];
 fullResultStored:false;deliveryToRelayConfirmed:boolean;automaticReplay:false;
 guidance:string;
}
export async function lookupCallOutcome(callId:string):Promise<CallOutcomeLookup>{
 const none:CallOutcomeLookup={found:false,fullResultStored:false,deliveryToRelayConfirmed:false,automaticReplay:false,
  guidance:'No stored call receipt. This does not prove the operation was never executed; check the actual project/job state before retrying.'};
 if(!callOutcomesEnabled()||typeof callId!=='string'||callId.length<8||callId.length>100)return none;
 try{
  const snapshot=await callOutcomeStore.getSnapshot<CallOutcomeRecord>('receipt',hash(callId));
  if(!snapshot||Date.now()-snapshot.metadata.mtimeMs>RETAIN_MS)return none;
  const data=snapshot.value;
  if(!isValid(data)||data.idHash!==hash(callId))return none;
  const uncertain=data.outcome==='started';
  return {
   found:true,
   outcome:data.outcome==='started'?'uncertain':data.outcome,
   tool:data.tool,startedAt:data.startedAt,settledAt:data.settledAt,
   durationMs:data.durationMs,errorCode:data.errorCode,
   ...(data.jobIds?.length?{jobIds:data.jobIds}:{}),
   recoveredUncertain:uncertain,
   fullResultStored:false,deliveryToRelayConfirmed:data.relayJournalConfirmed===true,automaticReplay:false,
   guidance:uncertain?
    'The call was received but its completion was not durably recorded. It may have completed before a crash. Inspect the actual state; never replay a mutation automatically.':
    data.outcome==='returned_success'?
     data.relayJournalConfirmed?'The relay confirmed a durable result receipt. Display in the calling AI is not confirmed; use recover_operation to retrieve the stored result if needed.':
     'The local agent returned success, but delivery to the relay/calling AI is not confirmed. Inspect actual state before any mutation retry.':
     data.outcome==='pending'?
      'The local agent returned a pending job. Query the existing job ID in jobIds using get_job; do not start a duplicate.':
      'The local agent reported failure. Check actual state before retrying because external side effects may still have occurred.'
  };
 }catch{return none;}
}
export const callOutcomeStatus=()=>({
 enabled:callOutcomesEnabled(),retainsPotentialMutationsOnly:true,
 maxFiles:FILES,maxDiskBytes:MAX_DISK_BYTES,retentionDays:7,
 writes,failedWrites,prunes,mergeConflicts,storage:callOutcomeStore.telemetry(),storesFullResults:false,storesArguments:false,
 storesPaths:false,storesRawCallIds:false,automaticReplay:false,
 deliveryAcknowledgementSupported:true
});
