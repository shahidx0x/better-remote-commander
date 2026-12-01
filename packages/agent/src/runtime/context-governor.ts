/** Unified model-facing text/JSON budget. Runs after real execution and
 * receipt settlement, before final WebSocket encoding. Guest RPC and script
 * input are deliberately separate; output projection cannot change execution.
 */
import type {ToolResult} from 'brc-shared';
import {retainContextPreview,contextPreviewStatus,dropContextPreview} from './context-preview.js';
const SOURCE=new Set(['read_file','read_code_file','read_symbol']);
const BATCH=new Set(['read_multiple_files','read_code_ranges','read_code_context','context_pack','project_context','run_parallel','wait_jobs','batch_tools','workspace_batch']);
const COMMAND=new Set(['run_command','get_job','start_process','read_process_output','interact_with_process','run_project_checks','verify_project']);
const MUTATION=new Set(['write_file','edit_block','edit_files','edit_code_ranges','replace_symbol','apply_patch','create_directory','move_file','delete_file','git_stage','git_commit','git_push','spawn_job','cancel_job']);
const SEARCH=/(?:search|symbol|reference|code_graph|project_map|lsp|semantic|list_directory|git_diff)/;
const stats={inspected:0,compacted:0,originalBytes:0,deliveredBytes:0,avoidedBytes:0,criticalOverrides:0,previewUnavailable:0,mediaBypassed:0,serializationFailures:0,pageSafetyOverrides:0};
export const contextGovernorEnabled=()=>process.env.BRC_CONTEXT_BUDGET!=='0'&&!['legacy','0'].includes(process.env.BRC_RESULT_TEXT_MODE??'');
const size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v)??'null','utf8');
function cap(){
 const n=Number(process.env.BRC_CONTEXT_MAX_BYTES);
 return Number.isFinite(n)&&n>=2000?Math.min(128000,Math.floor(n)):undefined;
}
export function modelContextBudget(tool:string,args:Record<string,unknown>={},isError=false){
 let budget=tool==='code_mode'?20000:tool==='agent_status'?2000:MUTATION.has(tool)?1500:SOURCE.has(tool)?6000:BATCH.has(tool)?16000:COMMAND.has(tool)?4000:SEARCH.test(tool)?5000:8000;
 if(isError)budget=Math.max(budget,6000);
 // Explicit page sizes are separate opt-ins, bounded by the transport and
 // the optional administrator ceiling. Never reinterpret JavaScript source.
 for(const k of ['maxChars','charLength','output_chars','outputChars','maxOutputChars']){
  const v=args[k];if(typeof v==='number'&&Number.isFinite(v)&&v>0)budget=Math.max(budget,Math.min(128000,Math.ceil(v*2+2048)));
 }
 if(tool==='code_mode'&&args.report==='full')budget=Math.max(budget,64000);
 return Math.min(cap()??128000,budget);
}
/** Native default pages are reduced only at the outer model-facing boundary.
 * Explicit windows, UI previews and nested Code Mode inputs are untouched. */
export function governedInputArgs(tool:string,args:Record<string,unknown>){
 if(process.env.BRC_SMALL_READ_PAGES!=='1'||!contextGovernorEnabled()||args.origin==='ui'||args.maxChars!==undefined||args.charLength!==undefined)return args;
 const defaults:Record<string,number>={read_file:4000,read_code_file:4000,read_multiple_files:10000,read_code_ranges:10000,project_context:10000};
 const n=defaults[tool];return n?{...args,maxChars:n}:args;
}
const ESSENTIAL=new Set(('error recovery executionOutcome mutationReceipt mutationChain verificationEvidence rollbackSnapshotId rollbackSnapshotIds automaticRetry callId tool status outcome state isError pending pendingJobs jobId jobIds group sessionId pid processRunning exitCode passed failed total changed dryRun writeCommitted committed alreadyApplied autoRebasedFromStaleHash path root sha256 currentSha256 sourceSha256 beforeSha256 afterSha256 beforeHash afterHash expected_sha256 expectedBefore afterDigest id operationId executionId traceId workflowId resumed allCallsSucceeded executionCompleted completedCalls completedSteps retries replayedSteps unawaitedCallsDrained partial truncated outputTruncated resultUnavailable notModified offset length startCharOffset totalChars totalLines charOffset charLength nextCharOffset sizeBytes moreLines hasMore nextOffset nextCursor cursor byteOffset nextByteOffset step_offset nextStepOffset stepLimit stepOffset stepLimitApplied read batch next continuation resultHandle contextHandle resultBudget commandFailureKind scriptDiagnostic scriptLocation scriptPhase scriptErrorName pageContinuationBlocked found deliveryToRelayConfirmed sideEffectsPossible recoveredUncertain uncertainty index errorCode durationMs noCallsStarted mode characterTruncated hasMoreLines completed cancelled cancelRequested elapsedMs startedAt settledAt found scanIncomplete actualReplacements failedFileIndex failedEditIndex candidateLines candidateWindow candidateWindows anchorStartLine currentAnchor diagnostic').split(' '));
const CONTAINERS=new Set(['files','steps','results','jobs','changes','codeMode','modelState','result','operations','checks','receipts','verification','entries','resourceDiagnostics']);
const own=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
/** Copy only evidence/continuation fields from known structured envelopes.
 * Full metadata and payload remain retrievable when a preview is retained.
 * Never manufacture success or change a native cursor. */
function evidence(v:unknown,depth=0):unknown{
 if(depth>9)return undefined;
 if(Array.isArray(v)){
  const list=v.map(x=>evidence(x,depth+1)).filter(x=>x!==undefined);
  return list.length?list:undefined;
 }
 if(!own(v))return undefined;
 const out:Record<string,unknown>={};
 for(const [k,x] of Object.entries(v)){
  if(ESSENTIAL.has(k)){
   // completedSteps/verification/recovery may contain full nested output.
   // Preserve native recovery objects and exact cursor contracts.
   out[k]=x;
  }else if(CONTAINERS.has(k)){
   const nested=evidence(x,depth+1);if(nested!==undefined)out[k]=nested;
  }
 }
 return Object.keys(out).length?out:undefined;
}
function compactMeta(meta:unknown){
 if(!own(meta))return {};
 if(size(meta)<=2500)return meta;
 const keys=['executionOutcome','mutationReceipt','mutationChain','verificationEvidence','callId','durationMs','agentQueueMs','agentTotalMs'];
 return Object.fromEntries(keys.filter(k=>k in meta).map(k=>[k,meta[k]]));
}
function diagnosticPreview(text:string,max:number,source:boolean){
 if(text.length<=max)return text;
 if(max<=0)return '';
 if(source)return text.slice(0,max);
 const head=Math.floor(max*.40),tail=Math.floor(max*.35);
 const middle=text.slice(head,text.length-tail),match=/\b(?:error|failed|fatal|exception|panic|traceback|TS\d{3,5}|ENOENT|EACCES|conflict)\b/i.exec(middle);
 const middleBudget=Math.max(0,max-head-tail-48);
 const diagnostic=match&&middleBudget>0?middle.slice(Math.max(0,match.index-40),Math.max(0,match.index-40)+middleBudget)+'\n':'';
 return text.slice(0,head)+'\n[... omitted ...]\n'+diagnostic+text.slice(-tail);
}
function sourcePrefix(meta:Record<string,unknown>,n:number){
 const source=meta.text;
 if(typeof source!=='string'||source.length<=n)return meta;
 const start=meta.mode==='characters'?meta.charOffset:meta.startCharOffset;
 if(typeof start!=='number'||typeof meta.path!=='string')return undefined;
 // The native offset is UTF-16. Do not advance across an unseen suffix.
 if(n>0&&n<source.length&&/[\uD800-\uDBFF]/.test(source[n-1])&&/[\uDC00-\uDFFF]/.test(source[n]))n--;
 if(n<=0)return undefined;
 const next=start+n,out={...meta,text:source.slice(0,n),truncated:true,characterTruncated:true,outputTruncated:true,nextCharOffset:next,
  next:{tool:'read_code_file',args:{path:meta.path,charOffset:next,charLength:4000}}};
 delete (out as Record<string,unknown>).receipt;
 if(meta.mode==='characters')(out as Record<string,unknown>).charLength=n;
 return out;
}
function hasPageCursor(value:unknown){
 const stack=[value];let visited=0;
 while(stack.length){const item=stack.pop();if(++visited>4096)return true;
  if(Array.isArray(item)){for(const x of item)if(x&&typeof x==='object')stack.push(x);}
  else if(own(item)){for(const [key,x]of Object.entries(item)){
   if(['read','batch','nextOffset','nextCursor','nextCharOffset','nextByteOffset','nextStepOffset','nextPage','continuations'].includes(key))return true;
   if(x&&typeof x==='object')stack.push(x);
  }}
 }
 return false;
}
const mayRetain=(tool:string)=>!/config|credential|pairing|plugin|auth|token/i.test(tool);
/** Return the already-serialized result for single-pass normal delivery.
 * Deliberate safety exception: keep all critical evidence if it alone
 * exceeds the soft model budget. The existing hard frame limit still holds. */
export function governResultJson(tool:string,args:Record<string,unknown>,result:ToolResult):string|undefined{
 let original:string;try{original=JSON.stringify(result);}catch{stats.serializationFailures++;return undefined;}
 if(typeof original!=='string')return undefined;
 if(!contextGovernorEnabled()||args.origin==='ui')return original;
 const originalBytes=Buffer.byteLength(original,'utf8');
 stats.inspected++;stats.originalBytes+=originalBytes;
 const finish=(encoded:string)=>{const bytes=Buffer.byteLength(encoded,'utf8');stats.deliveredBytes+=bytes;stats.avoidedBytes+=Math.max(0,originalBytes-bytes);return encoded;};
 if(result.content?.some(c=>c.type!=='text')){stats.mediaBypassed++;return finish(original);}
 // Native source pages are already bounded and have exact continuation
 // offsets. Preserve them instead of forcing extra remote read calls.
 // An explicitly requested administrator ceiling/small-page mode remains.
 const nativeSource=['read_file','read_code_file','read_multiple_files','read_code_ranges','read_symbol','workspace_batch'].includes(tool)||(tool==='start_search'&&args.wait===true);
 if(nativeSource&&!result.isError&&process.env.BRC_SMALL_READ_PAGES!=='1'&&cap()===undefined){stats.pageSafetyOverrides++;return finish(original);}
 const limit=modelContextBudget(tool,args,!!result.isError);
 if(originalBytes<=limit)return finish(original);
 // JSON.parse only for overflow: native values are not re-encoded via
 // toJSON multiple times, and projection works on a plain wire snapshot.
 let full:ToolResult;try{full=JSON.parse(original) as ToolResult;}catch{return finish(original);}
 const sc=own(full.structuredContent)?full.structuredContent:{};
 // Native paginated text and its cursor are a single contract. Only the
 // exact code-file prefix has a verified character continuation rewrite.
 // A soft context budget must not skip part of a page or its final lines.
 if(tool!=='read_code_file'&&tool!=='code_mode'&&!result.isError&&
   (['read_file','read_multiple_files','read_code_ranges','read_code_context','read_symbol'].includes(tool)||hasPageCursor(sc))&&!MUTATION.has(tool)){
  stats.pageSafetyOverrides++;return finish(original);
 }
 const critical=(evidence(sc)??{}) as Record<string,unknown>;
 // Active operation IDs and cancellation state are a control-plane API,
 // not optional diagnostics. Keep them even when many calls are active.
 if(tool==='agent_status'){
  if(Array.isArray(sc.operations))critical.operations=sc.operations;
  if(own(sc.resources)){
   const r=sc.resources,w=own(r.workerCoordination)?r.workerCoordination:undefined;
   critical.resources={...(typeof r.diskContextCacheBytes==='number'?{diskContextCacheBytes:r.diskContextCacheBytes}:{}),
    ...(w?{workerCoordination:Object.fromEntries(['plans','tasks','patches','receipts','patchBytes','estimatedRetainedBytes','pendingReview','spawnedModels','cancelledTasks','restoredPlans','persistent'].filter(k=>k in w).map(k=>[k,w[k]]))}:{}),
    ...(typeof r.activeToolCalls==='number'?{activeToolCalls:r.activeToolCalls}:{}),
    ...(typeof r.rssBytes==='number'?{rssBytes:r.rssBytes}:{}),
    ...(typeof r.lowResourceMode==='boolean'?{lowResourceMode:r.lowResourceMode}:{})};
  }
 }
 // Do not expose a nested return value's cursor without its complete data.
 if(tool==='code_mode'&&hasPageCursor(sc.result))delete critical.result;
 // Receipts prove a particular full page. Only preserve a notModified
 // acknowledgement or a complete, unaltered structured source page.
 if(sc.notModified===true&&typeof sc.receipt==='string')critical.receipt=sc.receipt;
 const preview=mayRetain(tool)?retainContextPreview(full,tool,originalBytes):null;
 if(!preview)stats.previewUnavailable++;
 if(tool==='code_mode'&&hasPageCursor(sc.result)&&!preview){stats.pageSafetyOverrides++;return finish(original);}
 const context:Record<string,unknown>={limited:true,limitBytes:limit,originalBytes,
  omittedDetails:true,automaticRetry:false,
  ...(preview?{previewId:preview.id,volatile:true,expiresAt:preview.expiresAt,redacted:preview.redacted}:{}),
  next:preview?'Use tools.results.get(previewId,{offset:0,length:4000}) or tools.results.search(previewId,query) inside Code Mode. Inspect omitted page details before advancing native cursors.':
   'Omitted detail is not retained by this governor. Use a narrower read/status request or an explicit larger page. Inspect side effects before any retry.'};
 let meta:Record<string,unknown>={...critical,outputTruncated:true,contextBudget:context};
 if(preview&&!sc.resultHandle)meta.resultHandle=preview;
 const out:ToolResult={...(full.isError!==undefined?{isError:full.isError}:{}),content:[{type:'text',text:'[BRC] Compact result; inspect structuredContent and contextBudget. Never replay completed or uncertain work to recover output.'}],
  structuredContent:meta,_meta:compactMeta(full._meta)};
 const encode=()=>JSON.stringify(out);
 const fits=()=>Buffer.byteLength(encode(),'utf8')<=limit;
 // Critical safety metadata may legitimately exceed a small per-tool cap.
 if(!fits()){
  if(tool==='read_code_file'&&typeof sc.text==='string'){if(preview)dropContextPreview(preview.id);stats.pageSafetyOverrides++;return finish(original);}
  context.criticalSafetyOverride=true;stats.criticalOverrides++;
 }else{
  // First try the exact original structured payload (no invented fields).
  const candidate={...sc,outputTruncated:true,contextBudget:context,...(preview&&!sc.resultHandle?{resultHandle:preview}:{})};
  out.structuredContent=candidate;
  if(fits())meta=candidate;
  else{
   out.structuredContent=meta;
   if(tool==='read_code_file'&&typeof sc.text==='string'){
    // Fit a contiguous source prefix against combined UTF-8 JSON size.
    let lo=0,hi=sc.text.length,best:Record<string,unknown>|undefined;
    while(lo<=hi){
     const n=(lo+hi)>>>1,part=sourcePrefix(sc,n);
     if(!part){lo=n+1;continue;}
     out.structuredContent={...part,outputTruncated:true,contextBudget:context,...(preview&&!sc.resultHandle?{resultHandle:preview}:{})};
     if(fits()){best=out.structuredContent;lo=n+1;}else hi=n-1;
    }
    if(best){meta=best;out.structuredContent=meta;}
    else{if(preview)dropContextPreview(preview.id);stats.pageSafetyOverrides++;return finish(original);}
   }else{
    // Prefer the workflow return value and useful small named fields.
    const ordered=['result','modelState','contextGovernor','performance','resourceDiagnostics','steps','files','results','matches','jobs','text','output',...Object.keys(sc)];
    for(const key of new Set(ordered)){
     if(!Object.prototype.hasOwnProperty.call(sc,key)||['__proto__','prototype','constructor','receipt','contextBudget','resultHandle','outputTruncated'].includes(key))continue;
     const existed=Object.prototype.hasOwnProperty.call(meta,key),old=meta[key];
     meta[key]=sc[key];
     if(!fits()){if(existed)meta[key]=old;else delete meta[key];}
    }
   }
  }
  // Receipts for compacted arbitrary pages must not attest unseen fields.
  // A native unchanged page may retain its own receipt only when all of its
  // original structured fields were delivered exactly.
  if(typeof sc.receipt==='string'&&sc.notModified!==true){
   const identical=Object.entries(sc).every(([k,v])=>k==='receipt'||JSON.stringify(meta[k])===JSON.stringify(v));
   if(!identical)delete meta.receipt;
  }
  const text=full.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n')??'';
  if(text&&!(tool==='read_code_file'&&typeof meta.text==='string')){
   const old=out.content,room=Math.max(0,limit-Buffer.byteLength(encode(),'utf8')-32);
   if(room>=120){
    let n=Math.min(text.length,room),selected='';
    for(let attempt=0;attempt<8&&n>=80;attempt++){
     selected=diagnosticPreview(text,n,SOURCE.has(tool)||tool==='read_multiple_files');
     out.content=[{type:'text',text:selected+'\n[BRC] Compact preview; see contextBudget for omissions.'}];
     if(fits())break;n=Math.floor(n/2);
    }
    if(!fits())out.content=old;
   }
  }
 }
 const encoded=encode();stats.compacted++;
 // Never inflate an already large result. Critical exceptions are visible
 // rather than pretending that a clipped mutation report is complete.
 if(Buffer.byteLength(encoded,'utf8')>=originalBytes){if(preview)dropContextPreview(preview.id);return finish(original);}
 return finish(encoded);
}
export function contextGovernorStatus(){
 return {...stats,enabled:contextGovernorEnabled(),configuredMaxBytes:cap()??null,
  approximateTokensAvoided:Math.floor(stats.avoidedBytes/3),estimate:'UTF-8 bytes / 3; actual model tokenization varies.',
  preview:contextPreviewStatus(),scope:'Outer text + structured result JSON only. Media/UI and explicit legacy mode exempt. Critical evidence can exceed the soft cap; transport hard limit unchanged. Guest input and execution unchanged.'};
}
