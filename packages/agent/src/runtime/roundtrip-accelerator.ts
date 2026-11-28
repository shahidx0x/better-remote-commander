/** Agent-local round-trip accelerator.
 * Persistent project sessions, local result handles, named reusable resource aliases
 * and durable fiber metadata. All records share harnessStateStore's 30 MiB quota.
 */
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {AgentError} from './errors.js';
import {harnessStateStore} from './bounded-local-store.js';
import {rootPath} from './workspace.js';
import {readAuthorizedContextPreview,dropContextPreview} from './context-preview.js';
import {captureVerifiedResultAccess,authorizeResultAccess,type ResultAccess} from './result-access.js';
import {safeUtf16End} from './adaptive-result-budget.js';

const VERSION=1;
const MAX_PROJECT_STATE_BYTES=96*1024;
const MAX_RECENT_ITEMS=32;
const MAX_RESULT_BYTES=2*1024*1024;
const MAX_RESULT_READ=32*1024;
const MAX_RESULT_HITS=20;
const MAX_FIBER_STEPS=50;
const MAX_FIBERS=64;
const MAX_ALIASES=96;
const MAX_PROJECT_SESSIONS=64;

const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
function json(value:unknown):string{
  try{return JSON.stringify(value);}catch{return JSON.stringify({unserializable:true});}
}
function boundedText(value:string,max:number){
  return value.length<=max?value:value.slice(0,max)+'…';
}
function cleanName(value:string,label:string,max=100){
  const out=value.trim();
  if(out.length<1||out.length>max)throw new AgentError('INVALID_ARGUMENT',label+' must be 1-'+max+' characters.');
  return out;
}
function secretKey(key:string){
  return /(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key)/i.test(key);
}
function sanitize(value:unknown,depth=0,maxString=16_000):unknown{
  if(depth>5)return '[depth-limited]';
  if(value===null||typeof value==='number'||typeof value==='boolean')return value;
  if(typeof value==='string'){
    let text=value;
    text=text.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}/gi,'Bearer [REDACTED]');
    text=text.replace(/\bbrc_(?:ak|dev)_[A-Za-z0-9_-]{10,}/gi,'[REDACTED_BRC_KEY]');
    text=text.replace(/\b(?:sk|pk)_[A-Za-z0-9_-]{16,}/g,'[REDACTED_KEY]');
    return boundedText(text,maxString);
  }
  if(Array.isArray(value))return value.slice(0,128).map(x=>sanitize(x,depth+1,maxString));
  if(typeof value==='object'){
    const out:Record<string,unknown>={};
    for(const [key,item] of Object.entries(value as Record<string,unknown>).slice(0,128))
      out[key]=secretKey(key)?'[REDACTED]':sanitize(item,depth+1,maxString);
    return out;
  }
  return String(value).slice(0,1000);
}
function assertStateSize(value:unknown){
  const bytes=Buffer.byteLength(json(value),'utf8');
  if(bytes>MAX_PROJECT_STATE_BYTES)
    throw new AgentError('PROJECT_SESSION_TOO_LARGE','Persistent project session state exceeds '+MAX_PROJECT_STATE_BYTES+' bytes.');
}
function uniqueRecent(values:string[],item:string){
  const normalized=item.slice(0,500);
  return [normalized,...values.filter(x=>x!==normalized)].slice(0,MAX_RECENT_ITEMS);
}

export interface ProjectSessionRecord {
  version:1;
  id:string;
  key:string;
  name:string;
  root?:string;
  state:Record<string,unknown>;
  createdAt:number;
  updatedAt:number;
  lastUsedAt:number;
  recentTools:string[];
  recentPaths:string[];
  jobIds:string[];
  terminalSessionIds:string[];
}
function projectSessionId(key:string){return digest('project-session\0'+key.toLowerCase()).slice(0,40);}
export async function openProjectSession(input:{name?:string;root?:string;state?:Record<string,unknown>}){
  if(!input.name&&!input.root)throw new AgentError('INVALID_ARGUMENT','Project session requires name or root.');
  const root=input.root?await rootPath(input.root):undefined;
  const name=cleanName(input.name??path.basename(root!),'Project session name');
  const key=(root??name).toLowerCase();
  const id=projectSessionId(key),now=Date.now();
  const old=await harnessStateStore.get<ProjectSessionRecord>('session',id);
  const state=sanitize(input.state??old?.state??{}) as Record<string,unknown>;
  assertStateSize(state);
  const record:ProjectSessionRecord=old&&old.version===VERSION?{
    ...old,name,root:root??old.root,state,updatedAt:now,lastUsedAt:now,
  }:{
    version:VERSION,id,key,name,root,state,createdAt:now,updatedAt:now,lastUsedAt:now,
    recentTools:[],recentPaths:[],jobIds:[],terminalSessionIds:[],
  };
  await harnessStateStore.put('session',id,record,{keep:MAX_PROJECT_SESSIONS});
  return record;
}
export async function getProjectSession(idOrName:string){
  const direct=await harnessStateStore.get<ProjectSessionRecord>('session',idOrName);
  if(direct)return direct;
  const rows=await harnessStateStore.list<ProjectSessionRecord>('session',MAX_PROJECT_SESSIONS);
  return rows.find(x=>x.value.name.toLowerCase()===idOrName.toLowerCase()||
    x.value.root?.toLowerCase()===idOrName.toLowerCase())?.value??null;
}
export async function updateProjectSession(idOrName:string,patch:Record<string,unknown>){
  const record=await getProjectSession(idOrName);
  if(!record)throw new AgentError('PROJECT_SESSION_NOT_FOUND','Persistent project session was not found.');
  const next=sanitize({...record.state,...patch}) as Record<string,unknown>;
  assertStateSize(next);
  record.state=next;record.updatedAt=Date.now();record.lastUsedAt=Date.now();
  await harnessStateStore.put('session',record.id,record);
  return record;
}
export async function listProjectSessions(limit=20){
  return (await harnessStateStore.list<ProjectSessionRecord>('session',Math.max(1,Math.min(64,limit))))
    .map(x=>({id:x.value.id,name:x.value.name,root:x.value.root??null,updatedAt:x.value.updatedAt,
      lastUsedAt:x.value.lastUsedAt,stateKeys:Object.keys(x.value.state).slice(0,40),
      recentTools:x.value.recentTools.slice(0,12),recentPaths:x.value.recentPaths.slice(0,12),
      jobIds:x.value.jobIds.slice(0,8),terminalSessionIds:x.value.terminalSessionIds.slice(0,8)}));
}
function candidatePaths(args:Record<string,unknown>):string[]{
  const keys=['path','file_path','root','cwd','source','destination'];
  const out:string[]=[];
  for(const key of keys)if(typeof args[key]==='string'&&path.isAbsolute(args[key] as string))
    out.push(path.resolve(args[key] as string));
  if(Array.isArray(args.paths))for(const item of args.paths)
    if(typeof item==='string'&&path.isAbsolute(item))out.push(path.resolve(item));
  return out.slice(0,12);
}
export async function observeProjectSession(
  id:string,tool:string,args:Record<string,unknown>,meta:Record<string,unknown>={},
){
  return observeProjectSessionBatch(id,[{tool,args,meta}]);
}
export async function observeProjectSessionBatch(
  id:string,events:Array<{tool:string;args:Record<string,unknown>;meta?:Record<string,unknown>}>,
){
  const record=await harnessStateStore.get<ProjectSessionRecord>('session',id);
  if(!record)return null;
  const observations=()=>JSON.stringify([record.recentTools,record.recentPaths,record.jobIds,record.terminalSessionIds]);
  const before=observations();
  for(const event of events.slice(-64)){
    record.recentTools=uniqueRecent(record.recentTools,event.tool);
    for(const p of candidatePaths(event.args))record.recentPaths=uniqueRecent(record.recentPaths,p);
    const meta=event.meta??{};
    if(typeof meta.jobId==='string')record.jobIds=uniqueRecent(record.jobIds,meta.jobId);
    if(typeof meta.sessionId==='string')record.terminalSessionIds=uniqueRecent(record.terminalSessionIds,meta.sessionId);
  }
  const now=Date.now();
  // Identical recent metadata does not justify another full record write.
  // Explicit state changes still persist immediately; refresh the heartbeat.
  if(observations()===before&&now-record.lastUsedAt<5000)return record;
  record.lastUsedAt=now;record.updatedAt=now;
  await harnessStateStore.put('session',record.id,record);
  return record;
}

export interface ResultHandleRecord {
  version:1;
  id:string;
  label:string;
  createdAt:number;
  touchedAt:number;
  bytes:number;
  originalBytes:number;
  partial:boolean;
  text:string;
  access?:ResultAccess;
}
async function storeSerializedResult(serialized:string,label:string,originalBytes:number){
  const access=await captureVerifiedResultAccess();
  if(!access)throw new AgentError('RESULT_ACCESS_CHANGED','Result access policy changed or is unavailable. Request a fresh authorized view; do not replay mutations.');
  const partial=originalBytes>MAX_RESULT_BYTES;
  let text=serialized;
  if(partial){
    // Cut on a UTF-8 codepoint boundary, not a UTF-16 character count.
    const bytes=Buffer.from(serialized,'utf8');
    let end=MAX_RESULT_BYTES;
    while(end>0&&(bytes[end]&0xc0)===0x80)end--;
    text=bytes.subarray(0,end).toString('utf8');
  }
  const id=randomUUID().replaceAll('-',''),now=Date.now();
  const record:ResultHandleRecord={version:VERSION,id,label:label.slice(0,120),createdAt:now,
    touchedAt:now,bytes:Buffer.byteLength(text,'utf8'),originalBytes,partial,text,access};
  await harnessStateStore.put('result',id,record);
  return {id,label:record.label,bytes:record.bytes,originalBytes,partial,
    local:true,storageQuotaBytes:30*1024*1024};
}
export async function putResultHandle(value:unknown,label='result'){
  const text=json(sanitize(value,0,MAX_RESULT_BYTES));
  return storeSerializedResult(text,label,Buffer.byteLength(text,'utf8'));
}
type StoredHandle=Awaited<ReturnType<typeof storeSerializedResult>>;
/** Deduplicate automatic overflow snapshots within ONE workflow. Opaque IDs
 * remain random. Explicit stores and different workflows retain independence. */
export class WorkflowResultMemo{
 private rows=new Map<string,StoredHandle>();
 hits=0;
 async store(text:string,label:string,size:number):Promise<StoredHandle>{
  // A partial record cannot prove exact equality of the whole stored text.
  if(size>MAX_RESULT_BYTES)return storeSerializedResult(text,label,size);
  const key=digest(label+'\0'+text),previous=this.rows.get(key);
  if(previous){
   const existing=await harnessStateStore.get<ResultHandleRecord>('result',previous.id);
   if(existing&&!existing.partial&&existing.text===text&&existing.label===label.slice(0,120)&&await authorizeResultAccess(existing.access)){
    this.rows.delete(key);this.rows.set(key,previous);this.hits++;return previous;
   }
   this.rows.delete(key);
  }
  const handle=await storeSerializedResult(text,label,size);
  this.rows.set(key,handle);if(this.rows.size>64)this.rows.delete(this.rows.keys().next().value!);
  return handle;
 }
 forget(id:string){for(const [key,row]of this.rows)if(row.id===id)this.rows.delete(key);}
}
export async function maybePutResultHandle(value:unknown,label:string,threshold=56_000,memo?:WorkflowResultMemo){
  // Serialize/redact once; never repeat this expensive pass for retained results.
  const text=json(sanitize(value,0,MAX_RESULT_BYTES)),size=Buffer.byteLength(text,'utf8');
  return size>threshold?(memo?memo.store(text,label,size):storeSerializedResult(text,label,size)):null;
}
function boundedInt(value:number|undefined,fallback:number,min:number,max:number){
  return Math.max(min,Math.min(max,typeof value==='number'&&Number.isFinite(value)?Math.trunc(value):fallback));
}
export async function readResultHandle(input:{id:string;offset?:number;length?:number;query?:string;limit?:number;contextBefore?:number;contextAfter?:number;caseSensitive?:boolean;peek?:boolean}){
  const volatileRecord=input.id.startsWith('ctx-')?await readAuthorizedContextPreview(input.id):null;
  const record=input.id.startsWith('ctx-')?volatileRecord:await harnessStateStore.get<ResultHandleRecord>('result',input.id);
  if(!record||(!volatileRecord&&!await authorizeResultAccess((record as ResultHandleRecord).access)))throw new AgentError('RESULT_HANDLE_NOT_FOUND','Local result handle was evicted or does not exist, or its original authorization expired. Retrieve fresh authorized data; never replay a mutation for output.');
  // get() already refreshes the on-disk mtime. A read must never reserialize,
  // rewrite and prune the complete store or resurrect a concurrently dropped handle.
  const length=boundedInt(input.length,input.id.startsWith('ctx-')?4000:12_000,200,MAX_RESULT_READ);
  const offset=boundedInt(input.offset,0,0,record.text.length);
  const base={id:record.id,label:record.label,bytes:record.bytes,originalBytes:record.originalBytes,partial:record.partial,...(volatileRecord?{volatile:true,redacted:volatileRecord.redacted,expiresAt:volatileRecord.expiresAt}: {})};
  if(input.peek){
    if(input.query?.trim())throw new AgentError('INVALID_ARGUMENT','Choose peek or search, not both.');
    const headLength=safeUtf16End(record.text,Math.min(record.text.length,Math.ceil(length/2)));
    const proposedTail=Math.max(headLength,record.text.length-Math.floor(length/2));
    const tailStart=safeUtf16End(record.text,proposedTail)===proposedTail?proposedTail:proposedTail+1;
    return {...base,head:record.text.slice(0,headLength),tail:record.text.slice(tailStart),
      omittedChars:tailStart-headLength,totalChars:record.text.length,hasMore:tailStart>headLength,
      nextOffset:headLength};
  }
  if(input.query?.trim()){
    if(input.query.length>512)throw new AgentError('INVALID_ARGUMENT','Result search query must be 1-512 characters.');
    const limit=boundedInt(input.limit,MAX_RESULT_HITS,1,MAX_RESULT_HITS);
    const before=boundedInt(input.contextBefore,240,0,4096),after=boundedInt(input.contextAfter,760,0,4096);
    // A literal escaped regex gives indexes in the original string, even when
    // Unicode case folding would change the length of a lowercased copy.
    const escaped=input.query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const re=new RegExp(escaped,input.caseSensitive?'gu':'giu');
    re.lastIndex=offset;
    const hits:{offset:number;startOffset:number;matchLength:number;text:string;contextTruncated:boolean}[]=[];
    let used=0,nextOffset=record.text.length,match:RegExpExecArray|null;
    while((match=re.exec(record.text))){
      const found=match.index;
      if(hits.length>=limit||length-used<80){nextOffset=found;break;}
      const wantedStart=Math.max(0,found-before),wantedEnd=Math.min(record.text.length,found+match[0].length+after);
      // Budget the combined returned snippets; prioritize the actual hit.
      const remaining=length-used;
      const start=Math.max(wantedStart,found-Math.max(0,remaining-match[0].length));
      const end=safeUtf16End(record.text,Math.min(wantedEnd,start+remaining));
      const text=record.text.slice(start,end);
      hits.push({offset:found,startOffset:start,matchLength:match[0].length,text,contextTruncated:start>wantedStart||end<wantedEnd});
      used+=text.length;
    }
    return {...base,query:input.query,offset,nextOffset,hasMore:nextOffset<record.text.length,hits,
      returnedChars:used,totalChars:record.text.length};
  }
  const text=record.text.slice(offset,safeUtf16End(record.text,Math.min(record.text.length,offset+length))),nextOffset=offset+text.length;
  return {...base,offset,nextOffset,hasMore:nextOffset<record.text.length,text};
}
export async function dropResultHandle(id:string){
  if(id.startsWith('ctx-')){if(!await readAuthorizedContextPreview(id))return {id,removed:false};return dropContextPreview(id);}
  const record=await harnessStateStore.get<ResultHandleRecord>('result',id);
  if(!record||!await authorizeResultAccess(record.access))return {id,removed:false};
  await harnessStateStore.remove('result',id);return {id,removed:true};
}

export type ResourceKind='terminal'|'browser';
export interface ResourceAliasRecord {
  version:1;
  id:string;
  kind:ResourceKind;
  name:string;
  reference:Record<string,unknown>;
  metadata:Record<string,unknown>;
  createdAt:number;
  updatedAt:number;
}
function aliasId(kind:ResourceKind,name:string){return digest('resource-alias\0'+kind+'\0'+name.toLowerCase()).slice(0,40);}
export async function saveResourceAlias(input:{
  kind:ResourceKind;name:string;reference:Record<string,unknown>;metadata?:Record<string,unknown>;
}){
  const name=cleanName(input.name,'Reusable session name');
  const id=aliasId(input.kind,name),now=Date.now();
  const old=await harnessStateStore.get<ResourceAliasRecord>('alias',id);
  const record:ResourceAliasRecord={
    version:VERSION,id,kind:input.kind,name,reference:sanitize(input.reference) as Record<string,unknown>,
    metadata:sanitize(input.metadata??{}) as Record<string,unknown>,createdAt:old?.createdAt??now,updatedAt:now,
  };
  await harnessStateStore.put('alias',id,record,{keep:MAX_ALIASES});
  return record;
}
export async function getResourceAlias(kind:ResourceKind,name:string){
  return harnessStateStore.get<ResourceAliasRecord>('alias',aliasId(kind,name));
}
export async function listResourceAliases(kind?:ResourceKind){
  return (await harnessStateStore.list<ResourceAliasRecord>('alias',MAX_ALIASES))
    .map(x=>x.value).filter(x=>!kind||x.kind===kind)
    .map(x=>({id:x.id,kind:x.kind,name:x.name,reference:x.reference,metadata:x.metadata,updatedAt:x.updatedAt}));
}
export async function forgetResourceAlias(kind:ResourceKind,name:string){
  await harnessStateStore.remove('alias',aliasId(kind,name));return {kind,name,removed:true};
}

export interface FiberRecord {
  version:1;
  id:string;
  name:string;
  planHash:string;
  steps:Array<Record<string,unknown>>;
  status:'created'|'running'|'succeeded'|'failed'|'cancelled'|'interrupted'|'uncertain';
  continueOnError:boolean;
  timeoutMs:number;
  createdAt:number;
  updatedAt:number;
  currentJobId?:string;
  jobStartStep?:number;
  jobIds:string[];
  completedSteps:number;
  lastJobStatus?:string;
}
function fiberId(name:string){return digest('fiber\0'+name.toLowerCase()).slice(0,40);}
export async function createFiber(input:{
  name:string;steps:Array<Record<string,unknown>>;continueOnError?:boolean;timeoutMs?:number;
}){
  const name=cleanName(input.name,'Fiber name');
  if(!Array.isArray(input.steps)||input.steps.length<1||input.steps.length>MAX_FIBER_STEPS)
    throw new AgentError('INVALID_ARGUMENT','Fiber requires 1-'+MAX_FIBER_STEPS+' steps.');
  const safeSteps=sanitize(input.steps) as Array<Record<string,unknown>>;
  const planHash=digest(json(safeSteps));
  const id=fiberId(name),now=Date.now();
  const old=await harnessStateStore.get<FiberRecord>('fiber',id);
  if(old&&old.planHash!==planHash&&['running','uncertain'].includes(old.status))
    throw new AgentError('FIBER_PLAN_CONFLICT','A different active fiber plan already uses this name.');
  const record:FiberRecord=old&&old.planHash===planHash?old:{
    version:VERSION,id,name,planHash,steps:safeSteps,status:'created',
    continueOnError:input.continueOnError===true,timeoutMs:Math.max(1000,Math.min(6*60*60_000,input.timeoutMs??30*60_000)),
    createdAt:now,updatedAt:now,jobIds:[],completedSteps:0,
  };
  record.updatedAt=now;
  await harnessStateStore.put('fiber',id,record);
  const rows=await harnessStateStore.list<FiberRecord>('fiber',MAX_FIBERS+20);
  for(const extra of rows.slice(MAX_FIBERS))if(!['running','uncertain'].includes(extra.value.status))
    await harnessStateStore.remove('fiber',extra.id);
  return record;
}
export async function getFiber(nameOrId:string){
  const direct=await harnessStateStore.get<FiberRecord>('fiber',nameOrId);
  if(direct)return direct;
  return harnessStateStore.get<FiberRecord>('fiber',fiberId(nameOrId));
}
export async function updateFiber(nameOrId:string,patch:Partial<FiberRecord>){
  const record=await getFiber(nameOrId);
  if(!record)throw new AgentError('FIBER_NOT_FOUND','Durable fiber was not found.');
  Object.assign(record,patch,{updatedAt:Date.now()});
  await harnessStateStore.put('fiber',record.id,record);
  return record;
}
export async function listFibers(limit=20){
  return (await harnessStateStore.list<FiberRecord>('fiber',Math.max(1,Math.min(MAX_FIBERS,limit))))
    .map(x=>({id:x.value.id,name:x.value.name,status:x.value.status,completedSteps:x.value.completedSteps,
      steps:x.value.steps.length,currentJobId:x.value.currentJobId??null,jobIds:x.value.jobIds.slice(-8),
      updatedAt:x.value.updatedAt}));
}

export async function roundTripAcceleratorStatus(){
  const [store,sessions,aliases,fibers,results]=await Promise.all([
    harnessStateStore.status(),
    harnessStateStore.list<ProjectSessionRecord>('session',10),
    harnessStateStore.list<ResourceAliasRecord>('alias',10),
    harnessStateStore.list<FiberRecord>('fiber',10),
    harnessStateStore.list<ResultHandleRecord>('result',10),
  ]);
  return {
    store,
    projectSessions:{max:MAX_PROJECT_SESSIONS,recent:sessions.map(x=>({id:x.value.id,name:x.value.name,root:x.value.root??null,updatedAt:x.value.updatedAt}))},
    resultHandles:{maxRecordBytes:MAX_RESULT_BYTES,recent:results.map(x=>({id:x.value.id,label:x.value.label,bytes:x.value.bytes,partial:x.value.partial,touchedAt:x.mtimeMs}))},
    reusableSessions:{max:MAX_ALIASES,recent:aliases.map(x=>({kind:x.value.kind,name:x.value.name,updatedAt:x.value.updatedAt}))},
    fibers:{max:MAX_FIBERS,maxSteps:MAX_FIBER_STEPS,recent:fibers.map(x=>({id:x.value.id,name:x.value.name,status:x.value.status,completedSteps:x.value.completedSteps,steps:x.value.steps.length}))},
  };
}
