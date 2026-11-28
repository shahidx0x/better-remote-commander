/** Cross-workflow in-flight coalescing for safe read-only tools.
 * Identical concurrent reads share one underlying local execution. No mutation,
 * session-creating, cursor-consuming, job-waiting or status tools are coalesced.
 */
import {createHash} from 'node:crypto';
import path from 'node:path';
import {AgentError} from './errors.js';
import {getCallContext} from '../context.js';

const MAX_INFLIGHT=256;
const SAFE_TOOLS=new Set([
  'read_file','read_multiple_files','read_code_file','read_code_ranges','read_symbol','get_file_info','list_directory',
  'git_status','git_diff','git_log','project_context','project_map','context_pack','code_graph',
  'lsp_query','ast_search','find_symbols','find_references','discover_checks','semantic_project_search',
]);
interface Entry<T>{
  key:string;
  tool:string;
  createdAt:number;
  controller:AbortController;
  promise:Promise<T>;
  subscribers:number;
  settled:boolean;
  scope?:string;
}
export function taskFingerprint(value:unknown):string|null{
  // Fail closed for non-JSON arguments; no lossy String(object) fallback.
  let visits=0;const ancestors=new Set<object>();
  const normalize=(v:unknown,depth=0):unknown=>{
    if(++visits>20000||depth>40)throw Error('fingerprint bounds');
    if(v===null||typeof v==='string'||typeof v==='boolean'||v===undefined)return v;
    if(typeof v==='number'){if(!Number.isFinite(v))throw Error('non-finite');return v;}
    if(typeof v!=='object'||ancestors.has(v))throw Error('non-JSON');
    ancestors.add(v);
    try{
      if(Array.isArray(v))return v.map(x=>normalize(x,depth+1));
      const proto=Object.getPrototypeOf(v);
      if(proto!==Object.prototype&&proto!==null)throw Error('non-JSON object');
      const out:Record<string,unknown>=Object.create(null);
      for(const key of Object.keys(v).sort())out[key]=normalize((v as Record<string,unknown>)[key],depth+1);
      return out;
    }finally{ancestors.delete(v);}
  };
  try{
    const encoded=JSON.stringify(normalize(value));
    return typeof encoded==='string'&&encoded.length<=1024*1024?createHash('sha256').update(encoded).digest('hex'):null;
  }catch{return null;}
}

class ReadOnlyCoalescer {
  private inflight=new Map<string,Entry<unknown>>();
  private started=0;
  private joined=0;
  private completed=0;
  private failed=0;
  private cancelledSubscribers=0;
  private abortedUnderlying=0;
  private maxObserved=0;
  private generation=0;
  private activeMutations=0;
  private bypassedForMutation=0;
  private scopedMutations=new Map<symbol,readonly string[]>();
  private activeExecutions=0;private scopedInvalidations=0;
  invalidate(){this.generation++;this.inflight.clear();}
  private overlaps(a:string,b:string){
    const key=(p:string)=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
    const contains=(x:string,y:string)=>{const r=path.relative(x,y);return !r||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));};
    return contains(key(a),key(b))||contains(key(b),key(a));
  }
  invalidatePaths(paths:readonly string[]){
    if(!paths.length||paths.some(p=>!path.isAbsolute(p))){this.invalidate();return;}
    this.scopedInvalidations++;
    for(const [key,entry]of this.inflight)if(!entry.scope||paths.some(p=>this.overlaps(p,entry.scope!)))this.inflight.delete(key);
  }
  /** Only native atomic source edits with validated exact paths use this. */
  beginScopedMutation(paths:readonly string[]){
    if(!paths.length||paths.some(p=>!path.isAbsolute(p))||this.scopedMutations.size>=128){this.beginMutation();let done=false;return ()=>{if(!done){done=true;this.endMutation();}};}
    const id=Symbol(),scope=[...paths];this.scopedMutations.set(id,scope);this.invalidatePaths(scope);
    return ()=>{if(this.scopedMutations.delete(id))this.invalidatePaths(scope);};
  }
  beginMutation(){this.activeMutations++;this.invalidate();}
  endMutation(){this.activeMutations=Math.max(0,this.activeMutations-1);this.invalidate();}

  eligible(tool:string,readOnly:boolean){
    return readOnly&&SAFE_TOOLS.has(tool);
  }
  async run<T>(
    tool:string,args:Record<string,unknown>,callerSignal:AbortSignal|undefined,
    invoke:(sharedSignal:AbortSignal)=>Promise<T>,namespace='workflow',scope?:string,
  ):Promise<{value:T;coalesced:boolean}>{
    callerSignal?.throwIfAborted();
    const independent=async()=>({value:await invoke(callerSignal??new AbortController().signal),coalesced:false});
    if(!this.eligible(tool,true)||args.isUrl===true||[args.path,args.file_path].some(v=>typeof v==='string'&&/^https?:\/\//i.test(v)))return independent();
    if(scope&&!path.isAbsolute(scope))scope=undefined;
    if(this.activeMutations||[...this.scopedMutations.values()].some(paths=>!scope||paths.some(p=>this.overlaps(p,scope!)))){this.bypassedForMutation++;return independent();}
    const ctx=getCallContext();
    const key=taskFingerprint([namespace,scope??null,this.generation,ctx?.remote??false,ctx?.client??null,tool,args]);
    if(!key)return independent();
    let entry=this.inflight.get(key) as Entry<T>|undefined;
    if(entry?.controller.signal.aborted||entry?.settled){this.inflight.delete(key);entry=undefined;}
    let coalesced=true;
    if(!entry){
      if(this.activeExecutions>=MAX_INFLIGHT)
        return {value:await invoke(callerSignal??new AbortController().signal),coalesced:false};
      coalesced=false;
      const controller=new AbortController();
      const created:Entry<T>={
        key,tool,scope,createdAt:Date.now(),controller,subscribers:0,settled:false,
        promise:undefined as unknown as Promise<T>,
      };
      this.activeExecutions++;
      created.promise=Promise.resolve().then(async()=>{
        try{
          const value=await invoke(controller.signal);
          this.completed++;
          return value;
        }catch(error){
          this.failed++;
          throw error;
        }finally{
          created.settled=true;this.activeExecutions--;
          if(this.inflight.get(key)===created)this.inflight.delete(key);
        }
      });
      this.inflight.set(key,created as Entry<unknown>);
      entry=created;
      this.started++;
      this.maxObserved=Math.max(this.maxObserved,this.activeExecutions);
    }else this.joined++;

    entry.subscribers++;
    let aborted=false;
    let abortReject:(reason?:unknown)=>void=()=>{};
    const abortPromise=new Promise<never>((_,reject)=>{abortReject=reject;});
    const onAbort=()=>{
      aborted=true;
      this.cancelledSubscribers++;
      abortReject(callerSignal?.reason??new AgentError('CANCELLED','Coalesced read caller was cancelled.'));
    };
    callerSignal?.addEventListener('abort',onAbort,{once:true});
    if(callerSignal?.aborted)onAbort();
    try{
      const value=callerSignal?await Promise.race([entry.promise,abortPromise]):await entry.promise;
      return {value,coalesced};
    }finally{
      callerSignal?.removeEventListener('abort',onAbort);
      entry.subscribers=Math.max(0,entry.subscribers-1);
      if(aborted&&!entry.settled&&entry.subscribers===0&&!entry.controller.signal.aborted){
        this.abortedUnderlying++;
        entry.controller.abort(new AgentError('CANCELLED','All coalesced read callers cancelled.'));
      }
    }
  }
  status(){
    const now=Date.now();
    return {
      enabled:true,maxInflight:MAX_INFLIGHT,inflight:this.inflight.size,activeExecutions:this.activeExecutions,scopedMutations:this.scopedMutations.size,scopedInvalidations:this.scopedInvalidations,
      safeTools:[...SAFE_TOOLS],started:this.started,joined:this.joined,completed:this.completed,
      failed:this.failed,generation:this.generation,activeMutations:this.activeMutations,bypassedForMutation:this.bypassedForMutation,cancelledSubscribers:this.cancelledSubscribers,
      abortedUnderlying:this.abortedUnderlying,maxObserved:this.maxObserved,
      active:[...this.inflight.values()].slice(0,24).map(e=>({
        tool:e.tool,ageMs:Math.max(0,now-e.createdAt),subscribers:e.subscribers,
      })),
      policy:'Only explicitly safe, idempotent read-only tools coalesce. Session creation, output cursors, job waits and all mutations always execute independently.',
    };
  }
}
export const readOnlyCoalescer=new ReadOnlyCoalescer();
