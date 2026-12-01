/** Agent-owned bounded local JSON stores with oldest-first eviction.
 * Never touches project files, credentials, relay state, or arbitrary paths.
 * Incremental accounting is valid only inside a cooperating-writer lease.
 * Generation/identity changes and periodic checks reconcile disk.
 * Uncertain or incomplete accounting never authorizes publication.
 */
import fs from 'node:fs/promises';
import type {Stats} from 'node:fs';
import os from 'node:os';
import {storageIoAdmission} from './resource-admission.js';
import {storageByteAdmission,recoveryByteAdmission} from './memory-admission.js';
import lockfile from 'proper-lockfile';
import path from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {homeDir} from '../transport/pairing.js';
import {AgentError} from './errors.js';

const OWNER='brc-bounded-store-v1\n';
const NAME=/^[a-z][a-z0-9-]{0,31}$/;
const ID=/^[a-zA-Z0-9._-]{1,128}$/;
const OWNED_RECORD=/^[a-z][a-z0-9-]{0,31}--[a-zA-Z0-9._-]{1,128}\.json$/;
const MAX_SCAN=4096;
// Recover legacy harness directories that grew past the old scan ceiling.
// New workflow history is count-bounded below; do not expand other stores.
const HARNESS_SCAN=8192,HARNESS_RECORD_LIMIT=6000,HARNESS_ACCOUNT_BYTES=6*1024*1024;
const HARNESS_HISTORY_KEEP=256,HARNESS_TRIM_WORK=64;
type LegacyFamily='call-outcomes'|'mutation-receipts'|'job-output'|'result-spool'|'terminal-journal'|'task-checkpoints'|'worker-plan-checkpoints'|'append-receipts';
const CHECKPOINT_ID=/^[0-9a-f]{8}-[0-9a-f-]{27,50}$/i;
const PLAN_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECEIPT_ID=/^[a-f0-9]{64}$/;
const SPILL_ID=/^j[a-z0-9]{7,64}\.(?:[0-9]|[1-4][0-9])$/;
const RECEIPT_TTL=7*24*60*60_000;
const JOB_RECORD=/^j[a-z0-9]{7,64}\.json$/;
const JOB_ID=/^j[a-z0-9]{7,64}$/;
const JOB_GRACE=6*60*60_000;
const MAX_BATCH_BYTES=8*1024*1024;
export function processMayBeAlive(pid:unknown){
  if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0)return false;
  try{process.kill(pid,0);return true;}catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH';}
}
const ACCOUNT_ENTRIES=1024,ACCOUNT_BYTES=768*1024,RECONCILE_MS=30_000,MAX_DIRTY=64;
let accountBudget=ACCOUNT_BYTES,pressureSampleAt=0;
function accountingBudget(max=ACCOUNT_BYTES){const now=Date.now();if(now-pressureSampleAt>=1000){pressureSampleAt=now;const free=os.freemem();accountBudget=free<768*1024*1024?0:free<1536*1024*1024?ACCOUNT_BYTES/2:ACCOUNT_BYTES;}return max*accountBudget/ACCOUNT_BYTES;}
const GENERATION='.brc-generation';
const directoryStamp=(st:Stats)=>[st.dev,st.ino,st.birthtimeMs,st.mtimeMs,st.ctimeMs].join(':');

interface Entry {
  file:string;
  name:string;
  bytes:number;
  mtimeMs:number;
  signature:string;
}
interface Accounting {root:string;generation:string;stamp:string;at:number;rows:Map<string,Entry>;bytes:number;estimatedBytes:number}
interface WriteLease {guard:()=>Promise<void>;mark:()=>Promise<string>;root:string;}
export interface LocalWriteOptions{keep?:number;expectedRevision?:string|null;skipIdentical?:boolean;}
export interface LocalWrite{category:string;id:string;value:unknown;options?:LocalWriteOptions;}
interface PreparedWrite{category:string;id:string;dest:string;name:string;bytes:Buffer;keep?:number;expectedRevision?:string|null;fingerprint?:string;release:()=>void;}
type Publication={bytes:number;pruned:number;metadata:LocalRecordMetadata};
export interface LocalRecordMetadata {
  id:string;
  bytes:number;
  mtimeMs:number;
  signature:string;
}
export interface StoreStatus {
  name:string;
  root:string;
  maxBytes:number;
  bytes:number;
  records:number;
  lastPruned:number;
  removedRecords:number;
  removedBytes:number;
  scanLimitHit:boolean;
  scanIncomplete:boolean;
}
const signature=(st:Stats)=>[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs,st.birthtimeMs].join(':');
function entry(file:string,name:string,st:Stats):Entry{
  return {file,name,bytes:st.size,mtimeMs:st.mtimeMs,signature:signature(st)};
}
function metadata(id:string,row:Entry):LocalRecordMetadata{
  return {id,bytes:row.bytes,mtimeMs:row.mtimeMs,signature:row.signature};
}
function retentionLimit(keep:number){
  if(!Number.isInteger(keep)||keep<1||keep>500)throw new AgentError('INVALID_ARGUMENT','Invalid local store retention limit.');
}
const newest=(a:Entry,b:Entry)=>b.mtimeMs-a.mtimeMs||a.name.localeCompare(b.name);
const oldest=(a:Entry,b:Entry)=>a.mtimeMs-b.mtimeMs||a.name.localeCompare(b.name);

export class BoundedLocalStore {
  private lane:Promise<void>=Promise.resolve();
  private lastPruned=0;
  private removedRecords=0;
  private removedBytes=0;
  private scanLimitHit=false;
  private scanIncomplete=false;
  private scans=0;
  private metadataChecks=0;
  private recordReads=0;
  private recordWrites=0;
  private quotaSorts=0;
  private filteredNames=0;
  private combinedRetentions=0;
  private rejectedIncompleteScans=0;
  private metadataLookups=0;
  private accounting?:Accounting;
  private dirtyNames=new Set<string>();
  private accountingHits=0;
  private reconciliations=0;
  private dirtyRefreshes=0;
  private leaseConflicts=0;
  private timestampSkips=0;
  private markerWrites=0;
  private transactions=0;
  private batchTransactions=0;
  private batchRecords=0;
  private revisionConflicts=0;
  private protectedJobRecords=0;
  private orphanTempsRemoved=0;
  private unchangedWrites=0;
  private readOnlyAccountingHits=0;
  private fingerprints=new Map<string,{signature:string;digest:string;at:number}>();
  private harnessTrimCursor=new Map<string,string>();
  telemetry(){return {readOnlyAccountingHits:this.readOnlyAccountingHits,unchangedWrites:this.unchangedWrites,transactions:this.transactions,batchTransactions:this.batchTransactions,batchRecords:this.batchRecords,revisionConflicts:this.revisionConflicts,protectedJobRecords:this.protectedJobRecords,orphanTempsRemoved:this.orphanTempsRemoved,accounting:{enabled:process.env.BRC_INCREMENTAL_STORAGE!=='0',hits:this.accountingHits,reconciliations:this.reconciliations,dirtyRefreshes:this.dirtyRefreshes,leaseConflicts:this.leaseConflicts,markerWrites:this.markerWrites,timestampSkips:this.timestampSkips,entries:this.accounting?.rows.size??0,estimatedBytes:this.accounting?.estimatedBytes??0,accountedBytes:this.accounting?.bytes??null,maxEstimatedBytes:this.accountBytes,maxEntries:this.accountEntries,reconcileMs:RECONCILE_MS,cooperatingWritersOnly:true}, scans:this.scans,metadataChecks:this.metadataChecks,recordReads:this.recordReads,recordWrites:this.recordWrites,quotaSorts:this.quotaSorts,filteredNames:this.filteredNames,combinedRetentions:this.combinedRetentions,rejectedIncompleteScans:this.rejectedIncompleteScans,metadataLookups:this.metadataLookups};}
  constructor(
    readonly name:string,
    private readonly configuredMaxBytes:number,
    readonly maxRecordBytes:number,
    private readonly legacyJobs=false,
    private readonly family?:LegacyFamily,
  ){
    const maxBytes=configuredMaxBytes;
    if(family&&(name!==family||legacyJobs))throw new Error('Invalid operational store layout.');
    if(legacyJobs&&name!=='jobs')throw new Error('Job layout is restricted to the existing jobs directory.');
    if(!NAME.test(name))throw new Error('Invalid bounded store name.');
    if(!Number.isFinite(maxBytes)||maxBytes<(family==='call-outcomes'?512*1024:1024*1024))throw new Error('Invalid bounded store quota.');
    if(!Number.isFinite(maxRecordBytes)||maxRecordBytes<1024||maxRecordBytes>maxBytes)
      throw new Error('Invalid bounded store record limit.');
  }
  get maxBytes(){
    if(this.family!=='job-output')return this.configuredMaxBytes;
    const n=Number(process.env.BRC_JOB_OUTPUT_QUOTA_BYTES);
    return Number.isFinite(n)&&n>0?Math.min(this.configuredMaxBytes,Math.max(2*1024*1024,Math.floor(n))):this.configuredMaxBytes;
  }
  private get isHarness(){return this.name==='harness-vnext'&&!this.legacyLayout;}
  private get accountEntries(){return this.isHarness?HARNESS_SCAN:ACCOUNT_ENTRIES;}
  private get accountBytes(){return this.isHarness?HARNESS_ACCOUNT_BYTES:ACCOUNT_BYTES;}
  private get scanLimit(){return this.isHarness?HARNESS_SCAN:MAX_SCAN;}
  private get ttl(){return this.family==='terminal-journal'?24*60*60_000:RECEIPT_TTL;}
  private get syncDurable(){return this.durableEnvelope||this.family==='append-receipts';}
  private get durableEnvelope(){return this.family==='terminal-journal'||this.family==='result-spool';}
  private get familyCategory(){return this.family==='job-output'?'spill':this.durableEnvelope?'envelope':this.family==='task-checkpoints'||this.family==='worker-plan-checkpoints'?'checkpoint':'receipt';}
  private get suffix(){return this.family==='job-output'?'.spill':'.json';}
  private get suffixLength(){return this.suffix.length;}
  private get legacyLayout(){return this.legacyJobs||!!this.family;}
  root(){return path.join(homeDir(),this.name);}
  private marker(){return path.join(this.root(),'.brc-owned');}
  private prefix(category:string){
    if(!NAME.test(category)||(this.legacyJobs&&category!=='job')||(this.family&&category!==this.familyCategory))throw new AgentError('INVALID_ARGUMENT','Invalid local store category.');
    return this.legacyLayout?'':category+'--';
  }
  private validId(id:string){return (this.legacyJobs?JOB_ID:this.family==='job-output'?SPILL_ID:this.family==='task-checkpoints'?CHECKPOINT_ID:this.family==='worker-plan-checkpoints'?PLAN_ID:this.family?RECEIPT_ID:ID).test(id);}
  private ownedName(name:string){return this.legacyJobs?JOB_RECORD.test(name):this.family?name.endsWith(this.suffix)&&this.validId(name.slice(0,-this.suffixLength)):OWNED_RECORD.test(name);}
  private file(category:string,id:string){
    const prefix=this.prefix(category);
    if(!this.validId(id))throw new AgentError('INVALID_ARGUMENT','Invalid local store record identifier.');
    return path.join(this.root(),prefix+id+this.suffix);
  }
  private async ensure():Promise<string>{
    const root=this.root();
    const st=await fs.lstat(root).catch((e:NodeJS.ErrnoException)=>{
      if(e.code==='ENOENT')return null;
      throw e;
    });
    if(!st){
      await fs.mkdir(root,{recursive:true,mode:0o700});
      await fs.writeFile(this.marker(),OWNER,{flag:'wx',mode:0o600}).catch(async e=>{
        if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;
      });
    }else if(!st.isDirectory()||st.isSymbolicLink()){
      throw new AgentError('UNSAFE_CACHE_ROOT','Local agent store must be a real directory, not a symlink.');
    }
    // The legacy jobs folder has always been agent-owned, with strict job
    // filenames. Adopt its existing layout without moving or deleting files.
    if(this.legacyLayout){
      const markerStat=await fs.lstat(this.marker()).catch(e=>{if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;});
      if(!markerStat)await fs.writeFile(this.marker(),OWNER,{flag:'wx',mode:0o600}).catch(e=>{if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;});
    }
    const markerStat=await fs.lstat(this.marker()).catch(()=>null);
    if(!markerStat?.isFile()||markerStat.isSymbolicLink()||markerStat.size!==Buffer.byteLength(OWNER))throw new AgentError('UNOWNED_CACHE_ROOT','Refusing unsafe local store marker.');
    const marker=await fs.readFile(this.marker(),'utf8').catch(()=>'');
    if(marker!==OWNER)throw new AgentError('UNOWNED_CACHE_ROOT','Refusing to modify an unrecognized local agent store.');
    return root;
  }
  clearAccounting(){
    this.accounting=undefined;this.dirtyNames.clear();this.fingerprints.clear();
  }
  private async readGeneration(root:string):Promise<string|null>{
    const file=path.join(root,GENERATION);
    const st=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
    if(!st)return '';
    if(!st.isFile()||st.isSymbolicLink()||st.size>64)
      throw new AgentError('LOCAL_STORE_CONFLICT','Unsafe storage generation marker.');
    const token=await fs.readFile(file,'utf8');
    return /^[a-f0-9]{32}$/.test(token)?token:null;
  }
  private async lease<T>(fn:(lease:WriteLease)=>Promise<T>):Promise<T>{
    // Settlement is not cancelled with the original operation: preserve recovery evidence.
    const release=await storageIoAdmission.acquire(undefined,30_000);
    try{return await this.leased(fn);}finally{release();}
  }
  private async leased<T>(fn:(lease:WriteLease)=>Promise<T>):Promise<T>{
    const root=await this.ensure(),lockPath=root+'.brc-storage.lock';
    let compromised=false,release:()=>Promise<void>;
    try{
      release=await lockfile.lock(root,{realpath:false,lockfilePath:lockPath,stale:30_000,update:10_000,
        retries:{retries:6,factor:1.5,minTimeout:10,maxTimeout:80},onCompromised:()=>{compromised=true;}});
    }catch(error){
      this.clearAccounting();this.leaseConflicts++;
      if((error as NodeJS.ErrnoException).code==='ELOCKED')
        throw new AgentError('LOCAL_STORE_BUSY','Another agent owns this storage transaction. Retry after it completes.',true);
      throw error;
    }
    let identity:Stats|undefined;
    let generation:string|undefined;
    const guard=async()=>{
      const st=await fs.lstat(lockPath).catch(()=>null);
      if(compromised||!identity||!st?.isDirectory()||st.isSymbolicLink()||
        st.dev!==identity.dev||st.ino!==identity.ino||st.birthtimeMs!==identity.birthtimeMs){
        compromised=true;throw new AgentError('LOCAL_STORE_LEASE_LOST','Storage ownership changed. Stop and reconcile before retrying.');
      }
    };
    try{
      identity=await fs.lstat(lockPath);
      await guard();this.transactions++;
      const mark=async()=>{
        if(generation)return generation;
        await guard();
        const token=randomBytes(16).toString('hex'),file=path.join(root,GENERATION);
        const existing=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
        if(existing&&(!existing.isFile()||existing.isSymbolicLink()||existing.size>64))
          throw new AgentError('LOCAL_STORE_CONFLICT','Unsafe storage generation marker.');
        const temp=file+'.'+process.pid+'.'+token+'.tmp';
        try{
          await fs.writeFile(temp,token,{flag:'wx',mode:0o600});
          for(let attempt=0;;attempt++){
            await guard();
            try{await fs.rename(temp,file);break;}
            catch(error){if(attempt>=4||!['EPERM','EACCES','EBUSY'].includes((error as NodeJS.ErrnoException).code??''))throw error;await new Promise(resolve=>setTimeout(resolve,25*(attempt+1)));}
          }
          this.markerWrites++;generation=token;return token;
        }finally{await fs.unlink(temp).catch(()=>{});}
      };
      return await fn({root,guard,mark});
    }catch(error){this.clearAccounting();throw error;}
    finally{
      // Never release a different writer's replacement lock.
      if(!compromised)try{await guard();await release();}catch{this.clearAccounting();}
    }
  }
  private makeAccounting(root:string,generation:string,stamp:string,rows:Entry[]):Accounting|undefined{
    const limit=accountingBudget(this.accountBytes);
    if(!limit||rows.length>this.accountEntries)return undefined;
    let bytes=0,estimatedBytes=0;
    const map=new Map<string,Entry>();
    for(const row of rows){
      bytes+=row.bytes;estimatedBytes+=256+2*(row.file.length+row.name.length+row.signature.length);
      if(estimatedBytes>limit)return undefined;
      map.set(row.name,row);
    }
    return {root,generation,stamp,at:Date.now(),rows:map,bytes,estimatedBytes};
  }
  private observeIdentity(file:string,st:Stats){
    const a=this.accounting;
    if(a&&a.root===path.dirname(file)&&a.rows.get(path.basename(file))?.signature!==signature(st))this.clearAccounting();
  }
  private accountDelete(name:string){
    this.fingerprints.delete(name);
    const a=this.accounting,row=a?.rows.get(name);
    if(a&&row){a.bytes-=row.bytes;a.estimatedBytes-=256+2*(row.file.length+row.name.length+row.signature.length);a.rows.delete(name);}
  }
  private accountPut(row:Entry){
    const a=this.accounting;if(!a)return;
    this.accountDelete(row.name);
    a.rows.set(row.name,row);a.bytes+=row.bytes;a.estimatedBytes+=256+2*(row.file.length+row.name.length+row.signature.length);
    if(a.rows.size>this.accountEntries||a.estimatedBytes>accountingBudget(this.accountBytes))this.clearAccounting();
  }
  private async accountingSnapshot(root:string){
    const enabled=process.env.BRC_INCREMENTAL_STORAGE!=='0';
    const generation=await this.readGeneration(root);
    const stamp=directoryStamp(await fs.lstat(root)),now=Date.now();
    if(!enabled||!accountingBudget(this.accountBytes)||(this.accounting?.estimatedBytes??0)>accountingBudget(this.accountBytes))this.clearAccounting();
    // All supported agent writers publish the generation under the same
    // short lease. No persistent fs.watch handle (Windows deletion can hang).
    const active=enabled;
    const a=this.accounting;
    if(active&&a&&generation!==null&&a.root===root&&a.generation===generation&&a.stamp===stamp&&
       now-a.at<RECONCILE_MS&&this.dirtyNames.size<=MAX_DIRTY){
      const dirty=[...this.dirtyNames];this.dirtyNames.clear();
      for(const name of dirty){
        const file=path.join(root,name);
        this.metadataChecks++;
        const st=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
        if(st&&(!st.isFile()||st.isSymbolicLink())){this.clearAccounting();break;}
        if(st)this.accountPut(entry(file,name,st));else this.accountDelete(name);
        this.dirtyRefreshes++;
      }
      if(this.accounting===a&&directoryStamp(await fs.lstat(root))===stamp){
        this.accountingHits++;return {entries:[...a.rows.values()],bytes:a.bytes};
      }
    }
    this.accounting=undefined;this.dirtyNames.clear();
    const {entries,incomplete}=await this.scan(root);this.reconciliations++;
    this.requireComplete(incomplete);
    const after=directoryStamp(await fs.lstat(root));
    if(after!==stamp){
      // Directory changed while enumerating: no stale aggregate can authorize a write.
      this.requireComplete(true);
    }
    if(active&&generation!==null)this.accounting=this.makeAccounting(root,generation,after,entries);
    return {entries,bytes:entries.reduce((n,e)=>n+e.bytes,0)};
  }
  private async accountCommitted(root:string,generation:string){
    const a=this.accounting;
    if(a&&a.root===root){
      a.generation=generation;a.stamp=directoryStamp(await fs.lstat(root));
    }else this.accounting=undefined;
  }
  private async scan(root:string,prefix='',filterId?:(id:string)=>boolean,collectTemps=false){
    this.scans++;
    const entries:Entry[]=[],orphanTemps:Entry[]=[];
    let limitHit=false,incomplete=false,count=0;
    for await(const dirent of await fs.opendir(root,{bufferSize:32})){
      if(dirent.name==='.brc-owned')continue;
      if(++count>this.scanLimit){limitHit=true;incomplete=true;break;}
      if(!dirent.isFile()||dirent.isSymbolicLink())continue;
      if(!dirent.name.endsWith(this.suffix)){
        if(collectTemps){
          const match=/^(.*)\.(\d+)\.([a-f0-9]{8}|[a-f0-9]{10}|[a-f0-9]{32})\.tmp$/.exec(dirent.name);
          if(match&&(this.ownedName(match[1])||(match[1]===GENERATION&&match[3].length===32))&&!processMayBeAlive(Number(match[2]))){
            const file=path.join(root,dirent.name);
            try{this.metadataChecks++;const st=await fs.lstat(file);
              if(st.isFile()&&!st.isSymbolicLink()&&Date.now()-st.mtimeMs>=2*60*60_000)orphanTemps.push(entry(file,dirent.name,st));
            }catch{incomplete=true;}
          }
        }
        continue;
      }
      if((prefix&&!dirent.name.startsWith(prefix))||(filterId&&!filterId(dirent.name.slice(prefix.length,-this.suffixLength)))){this.filteredNames++;continue;}
      const file=path.join(root,dirent.name);
      try{
        this.metadataChecks++;
        const st=await fs.lstat(file);
        if(st.isFile()&&!st.isSymbolicLink())entries.push(entry(file,dirent.name,st));
        else incomplete=true; // changed identity during enumeration
      }catch(e){
        incomplete=true; // a disappearing record also makes this snapshot uncertain
      }
    }
    this.scanLimitHit=limitHit;this.scanIncomplete=incomplete;
    if(this.accounting?.root===root&&(incomplete||entries.some(e=>this.accounting!.rows.get(e.name)?.signature!==e.signature)))this.clearAccounting();
    return {entries,incomplete,orphanTemps};
  }
  private requireComplete(incomplete:boolean){
    if(!incomplete)return;
    this.rejectedIncompleteScans++;
    throw new AgentError('LOCAL_STORE_SCAN_INCOMPLETE','Cannot safely account for local storage. Existing records were not replaced; inspect the owned store and retry.');
  }
  private async mayEvictJob(row:Entry){
    // A recovery ledger is not disposable history while an operation is
    // running or its outcome is uncertain. Never trim such records to speed
    // up the agent. Only recognized terminal records with no unresolved
    // mutation are eligible for automatic history eviction.
    if(this.isHarness&&/^(execution|trace)--/.test(row.name)){
      if(row.bytes>this.maxRecordBytes)return false;
      try{
        this.recordReads++;
        const r=JSON.parse(await fs.readFile(row.file,'utf8'));
        const category=row.name.startsWith('execution--')?'execution':'trace';
        if(r?.version!==1||r.id!==row.name.slice(category.length+2,-this.suffixLength))return false;
        if(!['completed','failed','cancelled'].includes(r.status)||!Number.isFinite(r.finishedAt))return false;
        if(category==='execution'&&(!Array.isArray(r.steps)||r.steps.some((s:{readOnly?:boolean;state?:string})=>!s.readOnly&&['started','uncertain'].includes(s.state??''))))return false;
        return true;
      }catch{return false;}
    }
    if(this.family==='append-receipts'){
      // A planned append is the only durable evidence of a possible write.
      // Keep it until reconciled or until its existing retention TTL expires.
      if(Date.now()-row.mtimeMs>this.ttl)return true;
      if(row.bytes>this.maxRecordBytes)return false;
      try{this.recordReads++;const r=JSON.parse(await fs.readFile(row.file,'utf8'));return r?.version===1&&r.state==='settled';}catch{return false;}
    }
    if(!this.legacyJobs)return true;
    if(row.bytes>this.maxRecordBytes)return false;
    try{
      this.recordReads++;
      const value=JSON.parse(await fs.readFile(row.file,'utf8'));
      if(value?.id!==row.name.slice(0,-5)||!Array.isArray(value.steps)||!Array.isArray(value.results))return false;
      if(['succeeded','failed','cancelled','timed_out','interrupted'].includes(value.status))return true;
      // Live owner records are pinned. A legacy record without owner identity
      // receives the same conservative six-hour grace as idle maintenance.
      if(['queued','running'].includes(value.status)){
        const protectedRecord=Number.isSafeInteger(value.ownerPid)&&value.ownerPid>0?processMayBeAlive(value.ownerPid):Date.now()-row.mtimeMs<JOB_GRACE;
        if(protectedRecord)this.protectedJobRecords++;
        return !protectedRecord;
      }
      return false;
    }catch{return false;}
  }
  private async removeEntry(row:Entry,guard?:()=>Promise<void>,strict=false,explicit=false){
    // Only our record names, never arbitrary JSON or symbolic links.
    if(!this.ownedName(row.name))return false;
    try{
      this.metadataChecks++;
      const current=await fs.lstat(row.file);
      if(!current.isFile()||current.isSymbolicLink()||signature(current)!==row.signature){this.accounting=undefined;if(strict)throw new AgentError('LOCAL_STORE_CONFLICT','Quota candidate changed. Reconcile before publishing.');return false;}
      if(!explicit&&!await this.mayEvictJob(row))return false;
      if((this.legacyJobs||this.isHarness||this.family==='append-receipts')&&signature(await fs.lstat(row.file))!==row.signature){this.clearAccounting();if(strict)throw new AgentError('LOCAL_STORE_CONFLICT','Job record changed during retention.');return false;}
      await guard?.();
      await fs.unlink(row.file);
      this.accountDelete(row.name);
      this.removedRecords++;this.removedBytes+=row.bytes;
      return true;
    }catch(error){this.accounting=undefined;if(error instanceof AgentError)throw error;if(strict)throw new AgentError('LOCAL_STORE_CONFLICT','Quota candidate could not be verified. Reconcile before publishing.');return false;}
  }
  private async trimRows(rows:Entry[],category:string,keep:number,protect?:string|ReadonlySet<string>,guard?:()=>Promise<void>){
    const prefix=this.prefix(category);
    const selected=rows.filter(e=>e.name.startsWith(prefix)&&this.validId(e.name.slice(prefix.length,-this.suffixLength)));
    const removedNames=new Set<string>();
    if(selected.length<=keep){this.harnessTrimCursor.delete(category);return {removed:0,removedBytes:0,removedNames};}
    selected.sort(oldest);
    const protectedNames=typeof protect==='string'?new Set([protect]):protect;
    let removed=0,removedBytes=0,attempts=0;
    const boundedHistory=this.isHarness&&(category==='execution'||category==='trace'||category==='result');
    // Retain newest evictable records, skipping pinned active jobs. Batch
    // targets are protected together, including older target replacements.
    // The newest retained window is protected; rotate past pinned records
    // instead of re-reading the same blocked oldest entries on every call.
    const candidates=boundedHistory?selected.slice(0,selected.length-keep):selected;
    const cursor=boundedHistory?candidates.findIndex(e=>e.name===this.harnessTrimCursor.get(category)):-1;
    for(let i=0;i<candidates.length;i++){
      if(selected.length-removed<=keep||(boundedHistory&&attempts++>=HARNESS_TRIM_WORK))break;
      const row=candidates[(cursor+1+i)%candidates.length];
      if(boundedHistory)this.harnessTrimCursor.set(category,row.name);
      if(!protectedNames?.has(row.name)&&await this.removeEntry(row,guard)){
        removed++;removedBytes+=row.bytes;removedNames.add(row.name);
      }
    }
    return {removed,removedBytes,removedNames};
  }
  private async pruneLocked(lease:WriteLease):Promise<{bytes:number;records:number;removed:number;removedBytes:number}>{
    const {root}=lease;
    this.clearAccounting();
    const {entries,incomplete,orphanTemps}=await this.scan(root,'',undefined,true);
    let bytes=entries.reduce((n,e)=>n+e.bytes,0),removed=0,removedBytes=0;
    if(incomplete)return {bytes,records:entries.length,removed,removedBytes};
    for(const row of orphanTemps){
      const pid=/\.(\d+)\.[a-f0-9]+\.tmp$/.exec(row.name);
      if(!pid||processMayBeAlive(Number(pid[1])))continue;
      try{const current=await fs.lstat(row.file);
        if(signature(current)!==row.signature||!current.isFile()||current.isSymbolicLink())continue;
        await lease.guard();await fs.unlink(row.file);this.orphanTempsRemoved++;
      }catch(error){if(error instanceof AgentError)throw error;}
    }
    if(bytes>this.maxBytes){await lease.mark();this.quotaSorts++;entries.sort(oldest);}
    for(const row of entries){
      if(bytes<=this.maxBytes)break;
      if(await this.removeEntry(row,lease.guard)){bytes-=row.bytes;removed++;removedBytes+=row.bytes;}
    }
    this.lastPruned=Date.now();
    return {bytes,records:Math.max(0,entries.length-removed),removed,removedBytes};
  }
  private serial<T>(fn:()=>Promise<T>):Promise<T>{
    const run=this.lane.catch(()=>{}).then(fn);
    this.lane=run.then(()=>{},()=>{});
    return run;
  }
  private prepare(category:string,id:string,value:unknown,options?:LocalWriteOptions):PreparedWrite{
    // Validate identifiers before encoding and before reserving publication RAM.
    const dest=this.file(category,id),name=path.basename(dest),keep=options?.keep;
    if(keep!==undefined)retentionLimit(keep);
    if(options?.expectedRevision!==undefined&&options.expectedRevision!==null&&typeof options.expectedRevision!=='string')
      throw new AgentError('INVALID_ARGUMENT','Invalid expected local record revision.');
    const lane=this.publicationLane(category);
    // A conservative transient reservation covers the native JSON encoder.
    // Inputs are internal bounded records; native stringify is not itself a
    // streaming allocator, so this is an admission estimate, not a heap cap.
    let release=lane.reserve((Buffer.isBuffer(value)?Math.min(value.length,this.maxRecordBytes):this.maxRecordBytes)+512);
    try{
    let digest:string|undefined;
    let encoded:string|Buffer;
    if(options?.skipIdentical&&(this.family==='task-checkpoints'||this.family==='worker-plan-checkpoints')){
      // Encode the stable checkpoint once. The touch timestamp is a
      // heartbeat, not a change to verification, scope or worker revision.
      const {touchedAt,...stable}=value as Record<string,unknown>;
      const json=JSON.stringify(stable);
      digest=createHash('sha256').update(json).digest('hex');
      encoded=json.slice(0,-1)+',"touchedAt":'+JSON.stringify(touchedAt)+'}';
    }else encoded=this.family==='job-output'&&Buffer.isBuffer(value)?value:JSON.stringify(value);
    if(this.family==='job-output'&&!Buffer.isBuffer(value))throw new AgentError('INVALID_ARGUMENT','Spill publication requires bytes.');
    if(typeof encoded!=='string'&&!Buffer.isBuffer(encoded))throw new AgentError('INVALID_ARGUMENT','Local record must be JSON or spill bytes.');
    const size=typeof encoded==='string'?Buffer.byteLength(encoded,'utf8'):encoded.length;
    if(size>this.maxRecordBytes)
      throw new AgentError('LOCAL_STORE_RECORD_TOO_LARGE',
        'Local agent record exceeds '+this.maxRecordBytes+' bytes; reduce the workflow/index payload.');
    // Synchronous transition: no other queued task can intervene between
    // the temporary encoder reservation and exact retained buffer charge.
    release();release=lane.reserve(size+512);
    const bytes=typeof encoded==='string'?Buffer.from(encoded,'utf8'):Buffer.from(encoded);
    return {category,id,dest,name,bytes,keep,expectedRevision:options?.expectedRevision,fingerprint:options?.skipIdentical?(digest??createHash('sha256').update(bytes).digest('hex')):undefined,release};
    }catch(error){release();throw error;}
  }
  async put(category:string,id:string,value:unknown,options?:LocalWriteOptions):Promise<Publication>{
    const prepared=this.prepare(category,id,value,options);
    try{return (await this.publish([prepared]))[0];}finally{prepared.release();}
  }
  /** One cooperative lease and generation for several independent atomic
   * publications. Not an all-or-nothing multi-file transaction. All targets
   * and CAS preconditions are checked before the first publication.
   */
  async putBatch(writes:readonly LocalWrite[]):Promise<Publication[]>{
    if(!writes.length||writes.length>50)throw new AgentError('INVALID_ARGUMENT','Local store batch must contain 1-50 records.');
    const prepared:PreparedWrite[]=[],releases:(()=>void)[]=[],names=new Set<string>();let total=0;
    try{
      for(const w of writes){const row=this.prepare(w.category,w.id,w.value,w.options);releases.push(row.release);
        if(names.has(row.name))throw new AgentError('INVALID_ARGUMENT','Duplicate local store batch target.');
        total+=row.bytes.length;if(total>MAX_BATCH_BYTES)throw new AgentError('LOCAL_STORE_BATCH_TOO_LARGE','Local storage batch exceeds 8 MiB.');
        names.add(row.name);prepared.push(row);
      }
      return await this.publish(prepared);
    }finally{for(const release of releases)release();}
  }
  private publicationLane(category:string){
    // Bulk source indexes/output must not consume receipt/ledger capacity.
    const bulk=this.family==='job-output'||this.family==='result-spool'||this.family==='terminal-journal'||this.name==='semantic-cache-v1'||
      (this.name==='harness-vnext'&&['result','snippet','session','alias'].includes(category));
    return bulk?storageByteAdmission:recoveryByteAdmission;
  }
  private async publish(items:PreparedWrite[]):Promise<Publication[]>{
    return this.serial(()=>this.lease(async lease=>{
      const {root}=lease,protectedNames=new Set(items.map(w=>w.name));
      let {entries,bytes:accountedBytes}=await this.accountingSnapshot(root);
      const statTarget=(dest:string)=>fs.lstat(dest).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
      const conflicts=async()=>{
        for(const w of items){
          const previous=entries.find(e=>e.name===w.name),old=await statTarget(w.dest);
          if(old?(!old.isFile()||old.isSymbolicLink()||!previous||signature(old)!==previous.signature):!!previous)return true;
        }
        return false;
      };
      if(await conflicts()){
        this.clearAccounting();({entries,bytes:accountedBytes}=await this.accountingSnapshot(root));
        if(await conflicts())throw new AgentError('LOCAL_STORE_CONFLICT','Local store record changed during accounting; retry publication.');
      }
      // Eviction candidates may have changed out of band since the warm
      // accounting snapshot. Reconcile before pressure-driven deletion.
      if(accountedBytes+items.reduce((n,w)=>n+w.bytes.length-(entries.find(e=>e.name===w.name)?.bytes??0),0)>this.maxBytes){
        this.clearAccounting();({entries,bytes:accountedBytes}=await this.accountingSnapshot(root));
        if(await conflicts())throw new AgentError('LOCAL_STORE_CONFLICT','Quota reconciliation detected a changed target.');
      }
      for(const w of items)if(w.expectedRevision!==undefined&&w.expectedRevision!==(entries.find(e=>e.name===w.name)?.signature??null)){
        this.revisionConflicts++;throw new AgentError('LOCAL_STORE_REVISION_CONFLICT','Local record revision changed. Read the current record before retrying.');
      }
      // Skip only a validated exact recent checkpoint; never extend TTL or
      // use a stale identity. Critical callers do not opt into this shortcut.
      if(items.length===1&&items[0].fingerprint){
        const w=items[0],old=entries.find(e=>e.name===w.name),known=this.fingerprints.get(w.name);
        if(old&&known&&known.signature===old.signature&&known.digest===w.fingerprint&&Date.now()>=known.at&&Date.now()-known.at<5000){
          this.unchangedWrites++;return [{bytes:old.bytes,pruned:0,metadata:metadata(w.id,old)}];
        }
      }
      // No batch member may be quota-evicted by a later member.
      if(items.reduce((n,w)=>n+w.bytes.length,0)>this.maxBytes)throw new AgentError('LOCAL_STORE_QUOTA','Batch targets cannot fit in the local store quota.');
      const generation=await lease.mark(),publishedRows:Publication[]=[];
      // Incremental migration: on new workflow records, trim a bounded
      // slice of older completed history. Never require thousands of
      // synchronous removals on a single edit or tool call.
      if(this.isHarness&&items.some(w=>!entries.some(e=>e.name===w.name))){
        for(const category of ['execution','trace','result']){
          const trimmed=await this.trimRows(entries,category,HARNESS_HISTORY_KEEP,protectedNames,lease.guard);
          entries=entries.filter(e=>!trimmed.removedNames.has(e.name));
          accountedBytes-=trimmed.removedBytes;
        }
        const additions=items.filter(w=>!entries.some(e=>e.name===w.name)).length;
        if(entries.length+additions>HARNESS_RECORD_LIMIT)throw new AgentError('LOCAL_STORE_QUOTA','Workflow history record capacity is occupied by protected or unreconciled records. Inspect recovery state before creating more.');
      }
      if(items.length>1){this.batchTransactions++;this.batchRecords+=items.length;}
      for(const w of items){
      const {category,id,dest,name,bytes,keep}=w;
      const previous=entries.find(e=>e.name===name);
      let projected=accountedBytes-(previous?.bytes??0)+bytes.length;
      const retained=entries.filter(e=>e.name!==name);
      // Never allow a burst of unresolved appends to evict their own
      // evidence or silently exceed the count cap. Fail before project I/O.
      if(this.family==='append-receipts'&&!previous&&keep!==undefined&&retained.filter(e=>this.ownedName(e.name)).length>=keep){
        const trimmed=await this.trimRows(retained,category,keep-1,protectedNames,lease.guard);
        for(let i=retained.length-1;i>=0;i--)if(trimmed.removedNames.has(retained[i].name))retained.splice(i,1);
        projected-=trimmed.removedBytes;
        if(retained.filter(e=>this.ownedName(e.name)).length>=keep)throw new AgentError('LOCAL_STORE_QUOTA','Append receipt capacity is occupied by unresolved records. Inspect existing outcomes before creating more.');
      }
      const temp=dest+'.'+process.pid+'.'+randomBytes(5).toString('hex')+'.tmp';
      let pruned=0,staged:Stats|undefined;
      try{
        if(this.syncDurable||(this.family&&this.family!=='job-output'&&process.env.BRC_SYNC_RECOVERY_RECEIPTS==='1')){
          const fd=await fs.open(temp,'wx',0o600);
          try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
        }else await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600});
        staged=await fs.lstat(temp);
        // Reserve byte quota before replacement. Preserve the previous target
        // if a scan is incomplete, quota is blocked or publication fails.
        if(projected>this.maxBytes){
          this.quotaSorts++;
          retained.sort(oldest);
          for(let i=0;i<retained.length&&projected>this.maxBytes;){
            const row=retained[i];
            if(!protectedNames.has(row.name)&&await this.removeEntry(row,lease.guard,true)){projected-=row.bytes;retained.splice(i,1);pruned++;}
            else i++;
          }
        }
        if(projected>this.maxBytes)throw new AgentError('LOCAL_STORE_QUOTA','Local agent storage is full and older records could not be safely evicted.');
        // Recheck the target before the atomic publication. Retry only the
        // same already-written snapshot on transient Windows conflicts.
        for(let attempt=0;;attempt++){
          const current=await statTarget(dest);
          if(current&&(!current.isFile()||current.isSymbolicLink()||!previous||signature(current)!==previous.signature)||!current&&previous)
            throw new AgentError('LOCAL_STORE_CONFLICT','Local store record changed before publication; retry after inspecting it.');
          await lease.guard();
          try{await fs.rename(temp,dest);break;}
          catch(error){
            if(attempt>=4||!['EPERM','EACCES','EBUSY'].includes((error as NodeJS.ErrnoException).code??''))throw error;
            await new Promise(resolve=>setTimeout(resolve,25*(attempt+1)));
          }
        }
      }finally{await fs.unlink(temp).catch(()=>{});}
      if(this.syncDurable){try{const fd=await fs.open(root,'r');try{await fd.sync();}finally{await fd.close();}}catch{/* Windows can decline directory sync. */}}
      this.recordWrites++;
      const current=await fs.lstat(dest);
      // Verify the published identity before trusting its metadata in a cache.
      // Rename can change ctime, so compare the stable file identity and size.
      if(!staged||!current.isFile()||current.isSymbolicLink()||current.size!==bytes.length||current.dev!==staged.dev||current.ino!==staged.ino||current.mtimeMs!==staged.mtimeMs)
        throw new AgentError('LOCAL_STORE_CONFLICT','Published local record changed unexpectedly; inspect before retrying.');
      const published=entry(dest,name,current);
      this.accountPut(published);
      if(w.fingerprint){this.fingerprints.set(name,{signature:published.signature,digest:w.fingerprint,at:Date.now()});if(this.fingerprints.size>128)this.fingerprints.delete(this.fingerprints.keys().next().value!);}
      retained.push(published);
      // Same reconciled metadata, no second directory scan or ownership read.
      if(this.family){
        for(let i=retained.length-1;i>=0;i--){
          const row=retained[i];
          if(!protectedNames.has(row.name)&&Date.now()-row.mtimeMs>this.ttl&&await this.removeEntry(row,lease.guard)){
            projected-=row.bytes;retained.splice(i,1);pruned++;
          }
        }
      }
      if(keep!==undefined){
        this.combinedRetentions++;
        const trimmed=await this.trimRows(retained,category,keep,protectedNames,lease.guard);
        pruned+=trimmed.removed;projected-=trimmed.removedBytes;
        entries=retained.filter(row=>!trimmed.removedNames.has(row.name));
      }else entries=retained;
      accountedBytes=projected;
      publishedRows.push({bytes:current.size,pruned,metadata:metadata(id,published)});
      }
      this.lastPruned=Date.now();
      await this.accountCommitted(root,generation);
      return publishedRows;
    }));
  }
  async get<T=unknown>(category:string,id:string):Promise<T|null>{
    const file=this.file(category,id);
    // Timestamp updates share the mutation lane so a read cannot create a
    // spurious publication conflict while a replacement is being prepared.
    return this.serial(async()=>{
      try{
        const st=await fs.lstat(file);
        this.observeIdentity(file,st);
        if(!st.isFile()||st.isSymbolicLink()||st.size>this.maxRecordBytes)return null;
        this.recordReads++;
        const raw=await fs.readFile(file,'utf8');
        const value=JSON.parse(raw) as T;
        // Bounded-rate access timestamps retain approximate LRU semantics.
        if(category!=='recovery'&&!this.legacyLayout){
          if(Date.now()-st.mtimeMs>=30_000){
            // Byte totals do not change; keep eviction ordering conservative.
            await fs.utimes(file,new Date(),new Date()).catch(()=>{});
            if(this.accounting){this.dirtyNames.add(path.basename(file));if(this.dirtyNames.size>MAX_DIRTY)this.clearAccounting();}
          }else this.timestampSkips++;
        }
        return value;
      }catch{return null;}
    });
  }
  /** Direct no-touch identity check. Cache callers must validate on each hit. */
  async getMetadata(category:string,id:string):Promise<LocalRecordMetadata|null>{
    const file=this.file(category,id);
    await this.ensure();
    this.metadataLookups++;
    try{
      this.metadataChecks++;
      const st=await fs.lstat(file);
      this.observeIdentity(file,st);
      if(!st.isFile()||st.isSymbolicLink()||st.size>this.maxRecordBytes)return null;
      return metadata(id,entry(file,path.basename(file),st));
    }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
  }
  /** Bounded no-touch snapshot, verifying identity before/after reading.
   * Recovery hints use this rather than refreshing record eviction times.
   */
  async getSnapshot<T=unknown>(category:string,id:string):Promise<{value:T;metadata:LocalRecordMetadata}|null>{
    const file=this.file(category,id);
    await this.ensure();
    for(let attempt=0;attempt<2;attempt++){
      let fd:Awaited<ReturnType<typeof fs.open>>|undefined;
      try{
        this.metadataChecks++;
        const before=await fs.lstat(file);
        this.observeIdentity(file,before);
        if(!before.isFile()||before.isSymbolicLink()||before.size>this.maxRecordBytes)return null;
        fd=await fs.open(file,'r');
        this.metadataChecks++;
        const opened=await fd.stat();
        if(signature(before)!==signature(opened))continue;
        const buffer=Buffer.alloc(before.size+1);
        let n=0;
        while(n<buffer.length){const r=await fd.read(buffer,n,buffer.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
        this.recordReads++;
        this.metadataChecks++;
        if(n!==before.size||signature(await fd.stat())!==signature(before))continue;
        this.metadataChecks++;
        const after=await fs.lstat(file);
        if(after.isSymbolicLink()||signature(after)!==signature(before))continue;
        return {value:JSON.parse(buffer.subarray(0,n).toString('utf8')) as T,metadata:metadata(id,entry(file,path.basename(file),after))};
      }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'||e instanceof SyntaxError)return null;throw e;}
      finally{await fd?.close();}
    }
    throw new AgentError('LOCAL_STORE_CONFLICT','Local record changed during snapshot read; retry.');
  }
  async remove(category:string,id:string):Promise<boolean>{
    const file=this.file(category,id);
    if(!await this.exists())return false;
    return this.serial(()=>this.lease(async lease=>{
      const st=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
      if(!st?.isFile()||st.isSymbolicLink())return false;
      let {entries}=await this.accountingSnapshot(lease.root);
      let row=entries.find(x=>x.file===file);
      if(!row||row.signature!==signature(st)){
        this.clearAccounting();({entries}=await this.accountingSnapshot(lease.root));row=entries.find(x=>x.file===file);
        if(!row||row.signature!==signature(st))throw new AgentError('LOCAL_STORE_CONFLICT','Record changed before removal.');
      }
      const gen=await lease.mark();
      if(!await this.removeEntry(row,lease.guard,false,true))throw new AgentError('LOCAL_STORE_CONFLICT','Record could not be safely removed.');
      await this.accountCommitted(lease.root,gen);return true;
    }));
  }
  async exists(){const st=await fs.lstat(this.root()).catch(e=>{if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;});return !!st?.isDirectory()&&!st.isSymbolicLink();}
  /** Fast metadata-only enumeration for cooperative stores. Never creates a
   * missing store, and reconciles on generation change/expiry. */
  async listAccountedMetadata(category:string,limit=100,filterId?:(id:string)=>boolean):Promise<LocalRecordMetadata[]>{
    const prefix=this.prefix(category);
    if(!await this.exists())return [];
    const project=(entries:Entry[])=>entries.filter(e=>{const id=e.name.slice(prefix.length,-this.suffixLength);return e.name.startsWith(prefix)&&this.validId(id)&&(!filterId||filterId(id));})
      .sort(newest).slice(0,Math.max(1,Math.min(limit,500))).map(e=>metadata(e.name.slice(prefix.length,-this.suffixLength),e));
    return this.serial(async()=>{
      // This optimistic path serves discovery hints only. A later payload
      // read validates file identity and authenticated content. It cannot
      // authorize quota accounting, publication, deletion or execution.
      const a=this.accounting,root=this.root();
      if(process.env.BRC_INCREMENTAL_STORAGE!=='0'&&a?.root===root&&Date.now()-a.at<RECONCILE_MS&&this.dirtyNames.size===0){
        await this.ensure();
        const stamp=directoryStamp(await fs.lstat(root)),generation=await this.readGeneration(root);
        if(this.accounting===a&&generation===a.generation&&stamp===a.stamp&&directoryStamp(await fs.lstat(root))===stamp){
          this.readOnlyAccountingHits++;return project([...a.rows.values()]);
        }
      }
      return this.lease(async lease=>project((await this.accountingSnapshot(lease.root)).entries));
    });
  }
  /** Read only a bounded prefix of an identity-checked record. */
  async readPrefix(category:string,id:string,expected:string,max=160):Promise<string|null>{
    const file=this.file(category,id);await this.ensure();let fd:Awaited<ReturnType<typeof fs.open>>|undefined;
    try{const before=await fs.lstat(file);this.metadataChecks++;
      if(!before.isFile()||before.isSymbolicLink()||signature(before)!==expected||before.size>this.maxRecordBytes)return null;
      fd=await fs.open(file,'r');if(signature(await fd.stat())!==expected)return null;
      const b=Buffer.alloc(Math.min(1024,Math.max(1,max),before.size));let n=0;
      while(n<b.length){const r=await fd.read(b,n,b.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}
      if(signature(await fd.stat())!==expected||signature(await fs.lstat(file))!==expected)return null;
      return b.subarray(0,n).toString('utf8');
    }catch{return null;}finally{await fd?.close();}
  }
  async listMetadata(category:string,limit=100,filterId?:(id:string)=>boolean):Promise<LocalRecordMetadata[]>{
    if(!NAME.test(category))throw new AgentError('INVALID_ARGUMENT','Invalid local store category.');
    const root=await this.ensure(),prefix=this.prefix(category);
    const {entries,incomplete}=await this.scan(root,prefix,id=>this.validId(id)&&(!filterId||filterId(id)));
    this.requireComplete(incomplete);
    return entries.sort(newest).slice(0,Math.max(1,Math.min(limit,500))).map(e=>metadata(e.name.slice(prefix.length,-this.suffixLength),e));
  }
  async list<T=unknown>(category:string,limit=100,filterId?:(id:string)=>boolean):Promise<{id:string;value:T;mtimeMs:number;bytes:number}[]>{
    if(!NAME.test(category))throw new AgentError('INVALID_ARGUMENT','Invalid local store category.');
    const root=await this.ensure(),prefix=this.prefix(category);
    const {entries}=await this.scan(root,prefix,id=>this.validId(id)&&(!filterId||filterId(id)));
    const selected=entries.sort(newest).slice(0,Math.max(1,Math.min(limit,500)));
    const out:{id:string;value:T;mtimeMs:number;bytes:number}[]=[];
    for(const row of selected){
      const id=row.name.slice(prefix.length,-this.suffixLength);
      if(!this.validId(id)||row.bytes>this.maxRecordBytes)continue;
      try{
        this.recordReads++;
        const value=JSON.parse(await fs.readFile(row.file,'utf8')) as T;
        out.push({id,value,mtimeMs:row.mtimeMs,bytes:row.bytes});
      }catch{}
    }
    return out;
  }
  /** Standalone maintenance; callers publishing a record should use put(...,{keep}). */
  async trimCategory(category:string,keep:number):Promise<number>{
    if(!NAME.test(category))throw new AgentError('INVALID_ARGUMENT','Invalid local store category.');
    retentionLimit(keep);
    return this.serial(()=>this.lease(async lease=>{
      const {entries}=await this.accountingSnapshot(lease.root),prefix=this.prefix(category);
      if(entries.filter(e=>e.name.startsWith(prefix)&&this.validId(e.name.slice(prefix.length,-this.suffixLength))).length<=keep)return 0;
      const gen=await lease.mark();
      const result=await this.trimRows(entries,category,keep,undefined,lease.guard);
      await this.accountCommitted(lease.root,gen);return result.removed;
    }));
  }
  async prune():Promise<{bytes:number;records:number;removed:number;removedBytes:number}>{
    return this.serial(()=>this.lease(lease=>this.pruneLocked(lease)));
  }
  /** Idle retention uses the same writer lease as publication. */
  async maintain(category:string,keep:number,now=Date.now()){
    const prefix=this.prefix(category);retentionLimit(keep);
    return this.serial(()=>this.lease(async lease=>{
      // Full metadata reconciliation is deliberate on the idle path.
      this.clearAccounting();
      const {entries,incomplete,orphanTemps}=await this.scan(lease.root,'',undefined,true);
      this.requireComplete(incomplete);
      const rows=entries.filter(e=>e.name.startsWith(prefix)&&this.ownedName(e.name));
      let bytes=rows.reduce((n,r)=>n+r.bytes,0),removed=0,removedBytes=0,temps=0;
      for(const row of orphanTemps){
        const pid=/\.(\d+)\.[a-f0-9]+\.tmp$/.exec(row.name);
        if(!pid||processMayBeAlive(Number(pid[1])))continue;
        try{if(signature(await fs.lstat(row.file))!==row.signature)continue;await lease.guard();await fs.unlink(row.file);temps++;this.orphanTempsRemoved++;removedBytes+=row.bytes;}catch(error){if(error instanceof AgentError)throw error;}
      }
      rows.sort(oldest);
      for(const row of rows){
        if(now-row.mtimeMs<60_000)continue;
        if(now-row.mtimeMs>this.ttl||rows.length-removed>keep||bytes>this.maxBytes){
          await lease.mark();
          if(await this.removeEntry(row,lease.guard)){removed++;removedBytes+=row.bytes;bytes-=row.bytes;}
        }
      }
      return {scanned:entries.length+orphanTemps.length,kept:rows.length-removed,keptBytes:bytes,removed:removed+temps,removedBytes,removedOrphanTemps:temps,skippedUnowned:entries.length-rows.length};
    }));
  }
  private lastMaintenanceAt=0;
  async maintainIfDue(category:string,keep:number,intervalMs=3_600_000){
    if(Date.now()-this.lastMaintenanceAt<intervalMs||!await this.exists())return;
    const result=await this.maintain(category,keep);this.lastMaintenanceAt=Date.now();return result;
  }
  async pruneExisting(){
    const st=await fs.lstat(this.root()).catch(e=>{if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;});
    if(st?.isDirectory()&&!st.isSymbolicLink())return this.prune();
  }
  async status():Promise<StoreStatus>{
    const root=await this.ensure();
    const {entries,incomplete}=await this.scan(root);
    // An explicit fresh status also invalidates a potentially outdated local
    // accounting snapshot, including unsupported out-of-band changes.
    if(this.accounting&&(incomplete||entries.length!==this.accounting.rows.size||entries.some(e=>this.accounting!.rows.get(e.name)?.signature!==e.signature)))this.clearAccounting();
    return {
      name:this.name,root,maxBytes:this.maxBytes,
      bytes:entries.reduce((n,e)=>n+e.bytes,0),records:entries.length,
      lastPruned:this.lastPruned,removedRecords:this.removedRecords,
      removedBytes:this.removedBytes,scanLimitHit:this.scanLimitHit,scanIncomplete:incomplete
    };
  }
}

export const HARNESS_STATE_BYTES=30*1024*1024;
export const SEMANTIC_CACHE_BYTES=64*1024*1024;
export const harnessStateStore=new BoundedLocalStore('harness-vnext',HARNESS_STATE_BYTES,8*1024*1024);
export const semanticCacheStore=new BoundedLocalStore('semantic-cache-v1',SEMANTIC_CACHE_BYTES,20*1024*1024);
export const jobHistoryStore=new BoundedLocalStore('jobs',32*1024*1024,1024*1024,true);
export const callOutcomeStore=new BoundedLocalStore('call-outcomes',512*1024,4096,false,'call-outcomes');
export const mutationReceiptStore=new BoundedLocalStore('mutation-receipts',1024*1024,4096,false,'mutation-receipts');
export const jobSpillStore=new BoundedLocalStore('job-output',64*1024*1024,2*1024*1024,false,'job-output');
export const taskCheckpointStore=new BoundedLocalStore('task-checkpoints',4*1024*1024,512*1024,false,'task-checkpoints');
export const workerCheckpointStore=new BoundedLocalStore('worker-plan-checkpoints',2*1024*1024,512*1024,false,'worker-plan-checkpoints');
export const resultSpoolStore=new BoundedLocalStore('result-spool',64*1024*1024,720*1024,false,'result-spool');
export const terminalJournalStore=new BoundedLocalStore('terminal-journal',8*1024*1024,1400*1024,false,'terminal-journal');
export const appendReceiptStore=new BoundedLocalStore('append-receipts',1024*1024,4096,false,'append-receipts');
export const encryptedStores=[resultSpoolStore,terminalJournalStore] as const;
export const additionalRecoveryStores=[...encryptedStores,appendReceiptStore] as const;
export const operationalStores=[callOutcomeStore,mutationReceiptStore,jobSpillStore,taskCheckpointStore,workerCheckpointStore] as const;
