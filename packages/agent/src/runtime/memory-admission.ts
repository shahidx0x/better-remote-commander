/** Process-wide estimated transient byte admission. Separate critical lanes
 * avoid waiting on a resource held by an enclosing operation. No disk state,
 * forced GC, timers or OS-wide RSS guarantee. Rejections happen before work
 * (or before the next source allocation), never by replaying a mutation.
 */
import os from 'node:os';
import {AsyncLocalStorage} from 'node:async_hooks';
import {AgentError} from './errors.js';
const MiB=1024*1024;
let sampleAt=-Infinity,freeBytes=Infinity;
function freeMemory(){
 const now=performance.now();
 if(now-sampleAt>=1000){freeBytes=os.freemem();sampleAt=now;}
 return freeBytes;
}
function adaptive(max:number,min:number){
 const free=freeMemory();
 return Math.max(min,Math.min(max,free<768*MiB?Math.floor(max/4):free<1536*MiB?Math.floor(max/2):max));
}
export class ByteAdmission{
 private bytes=0;private active=0;private peak=0;private peakActive=0;private admitted=0;private rejected=0;
 constructor(readonly name:string,readonly maxBytes:number,readonly maxEntries:number,private readonly capacity:()=>number=()=>maxBytes){}
 private limit(){return Math.max(0,Math.min(this.maxBytes,this.capacity()));}
 reserve(bytes:number):()=>void{
  if(!Number.isSafeInteger(bytes)||bytes<0)throw new AgentError('INVALID_ARGUMENT','Invalid resource byte estimate.');
  // Limits are non-waiting: a source operation may already hold file locks,
  // and a recovery publication must not deadlock with an enclosing task.
  const n=Math.max(1,bytes);
  if(n>this.limit()-this.bytes||this.active>=this.maxEntries){
   this.rejected++;throw new AgentError('RESOURCE_MEMORY_BUSY','Managed byte budget is full ('+this.name+'). No additional allocation was admitted; reduce batch size or retry after inspecting operation state.',true);
  }
  this.bytes+=n;this.active++;this.admitted++;
  this.peak=Math.max(this.peak,this.bytes);this.peakActive=Math.max(this.peakActive,this.active);
  let released=false;
  return ()=>{if(released)return;released=true;this.bytes-=n;this.active--;};
 }
 status(){return {name:this.name,active:this.active,estimatedBytes:this.bytes,peakEstimatedBytes:this.peak,peakActive:this.peakActive,
  maxBytes:this.maxBytes,effectiveMaxBytes:this.limit(),maxEntries:this.maxEntries,admitted:this.admitted,rejected:this.rejected};}
}
// Separate pools are intentional. A large inbound message or user file
// cannot consume the reserved capacity for control and durable evidence.
export const inputByteAdmission=new ByteAdmission('remote inputs',64*MiB,96,()=>adaptive(64*MiB,16*MiB));
export const controlByteAdmission=new ByteAdmission('control inputs',4*MiB,16);
export const sourceByteAdmission=new ByteAdmission('source buffers',128*MiB,128,()=>adaptive(128*MiB,32*MiB));
export const hashByteAdmission=new ByteAdmission('hash chunks',6*MiB,48);
export const recoveryHashByteAdmission=new ByteAdmission('critical hash chunks',2*MiB,16);
export const storageByteAdmission=new ByteAdmission('bulk publication buffers',48*MiB,128,()=>adaptive(48*MiB,24*MiB));
export const recoveryByteAdmission=new ByteAdmission('recovery publication buffers',24*MiB,128);
const pools=[inputByteAdmission,controlByteAdmission,sourceByteAdmission,hashByteAdmission,recoveryHashByteAdmission,storageByteAdmission,recoveryByteAdmission];
export function byteAdmissionStatus(){
 const lanes=pools.map(p=>p.status());
 return {lanes,estimatedBytes:lanes.reduce((n,l)=>n+l.estimatedBytes,0),
  maxManagedBytes:lanes.reduce((n,l)=>n+l.maxBytes,0),policy:'Process-local estimates, not a heap/RSS or child-process quota. No waits while holding file locks. Critical recovery and control capacity is separate.'};
}
type SourceScope={releases:(()=>void)[];closed:boolean};
const scopes=new AsyncLocalStorage<SourceScope>();
/** Only bounded native leaf readers/editors use this lifetime. Long-running
 * orchestration, parsers and arbitrary child processes keep their own limits. */
export async function withSourceBufferScope<T>(fn:()=>Promise<T>):Promise<T>{
 const existing=scopes.getStore();if(existing&&!existing.closed)return fn();
 const scope:SourceScope={releases:[],closed:false};
 try{return await scopes.run(scope,fn);}
 finally{scope.closed=true;for(const release of scope.releases)release();scope.releases.length=0;}
}
export function reserveSourceBuffer(bytes:number):()=>void{
 const scope=scopes.getStore();
 // Allow for a UTF-16 decoded copy when the leaf retains the source.
 const release=sourceByteAdmission.reserve(scope&&!scope.closed?bytes*3+256:bytes+256);
 if(scope&&!scope.closed){scope.releases.push(release);return ()=>{};}
 return release;
}
export const SOURCE_BUFFER_TOOLS=new Set(['read_code_file','read_code_ranges','read_symbol','edit_files','edit_code_ranges','replace_symbol']);
