/** Content-addressed reuse: only an explicit caller-owned receipt can omit data.
 * No transcript cache, cross-session state, or automatic replay. */
import {createHash} from 'node:crypto';
import {z} from 'zod';

export const ContextReceiptSchema=z.string().regex(/^[a-f0-9]{64}$/).optional()
  .describe('Receipt from the same previously received result. If unchanged, return a small notModified receipt instead of duplicate content. Omit to retrieve full content.');

export function withContextReceipt(tool:string,data:Record<string,unknown>,previous?:string){
  // Include tool and all substantive fields; omit only volatile graph counters.
  const graph=data.graph as Record<string,unknown>|undefined;
  const stable=tool==='context_pack'&&graph
    ?{...data,graph:{...graph,cache:undefined,charactersBefore:undefined}}
    :data;
  const receipt=createHash('sha256').update(tool).update('\0').update(JSON.stringify(stable)).digest('hex');
  if(previous===receipt&&data.graphStale!==true&&graph?.stale!==true)return {
    notModified:true,receipt,
    ...(typeof data.path==='string'?{path:data.path}:{}),
    ...(typeof data.root==='string'?{root:data.root}:{}),
    ...(typeof data.sha256==='string'?{sha256:data.sha256}:{}),
    ...(data.truncated!==undefined?{truncated:data.truncated}:{}),
    ...(data.partial!==undefined?{partial:data.partial}:{}),
    note:'Same context as your previous receipt. Reuse that result; omit ifNoneMatch to retrieve it again.',
  };
  return {...data,receipt};
}

const STOP=new Set(['a','an','the','to','of','in','on','for','and','or','is','it','with','this','that','how','can','please','fix','find','show','where','what','why','does','not','from']);
function words(value:string){
  return value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2').toLowerCase().match(/[a-z0-9]+/g)??[];
}
export function taskTerms(query:string){
  return [...new Set(words(query).filter(w=>w.length>=2&&!STOP.has(w)))].slice(0,20);
}
export function taskMatch(value:string,terms:readonly string[]){
  if(!terms.length)return 0;
  const normalized=words(value), exact=new Set(normalized),joined=normalized.join('');
  let score=0;
  for(const term of terms)score+=exact.has(term)?4:joined.includes(term)?1:0;
  return score;
}

/** The raw file hash and exact range identify a source page without decoding
 * or splitting unchanged source. File access and hashing still run fresh. */
export function sourcePageReceipt(file:string,digest:string,range:readonly unknown[]){
  return createHash('sha256').update('brc-source-page-v1\0').update(JSON.stringify([file,digest,...range])).digest('hex');
}

const REPEATED_READS=new Set(['read_file','read_multiple_files','read_code_file','get_file_info','list_directory','project_context','project_map','context_pack','git_status','git_diff','git_log','find_symbols','find_references','ast_search']);
type ReadStep={tool:string;outcome:string;durationMs:number;attempts?:number;errorCode?:string;jobId?:string;outputTruncated?:boolean;replayed?:boolean;coalesced?:boolean;parked?:boolean;autoEscalated?:boolean;role?:string;specialty?:string;projectKey?:string;autoSpecialist?:boolean;escalationReason?:string};
/** Keep all failures, writes, pending/uncertain steps and exceptional reads.
 * Only ordinary repeated successes are omitted from the model-facing report.
 * The original steps remain intact for internal checks, recovery and logs. */
export function compactReadStepReport<T extends ReadStep>(steps:readonly T[],full=false){
  if(full||steps.length<8)return {steps};
  const seen=new Set<string>();
  const kept:Array<T&{index:number}>=[];
  let omitted=0;
  for(let index=0;index<steps.length;index++){
    const s=steps[index];
    const eligible=REPEATED_READS.has(s.tool)&&s.outcome==='ok'&&!s.errorCode&&!s.jobId&&!s.outputTruncated&&!s.replayed&&!s.coalesced&&!s.parked&&!s.autoEscalated&&!s.escalationReason&&(s.attempts??1)<=1;
    const key=JSON.stringify([s.tool,s.role,s.specialty,s.projectKey,s.autoSpecialist]);
    if(eligible&&seen.has(key)){omitted++;continue;}
    if(eligible)seen.add(key);
    kept.push({...s,index});
  }
  if(!omitted)return {steps};
  return {steps:kept,stepReport:{mode:'compact',totalSteps:steps.length,omittedSuccessfulReads:omitted,note:'Repeated successful read details omitted; modelState.progress/tools contain totals. Errors, writes, jobs and unusual steps remain. Request report=full for per-step detail on future workflows.'}};
}

