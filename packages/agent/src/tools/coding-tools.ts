/** Bounded coding workflows; existing policy validation remains the authority. */
import path from 'node:path';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { DEFAULT_WORKFLOW, playwrightPolicy } from '../runtime/browser-workflow.js';
import { failureReason, failureLogPath } from '../runtime/failure-log.js';
import type { ToolResult } from 'brc-shared';
import type { ToolDefinition } from '../core/tool-definitions.js';
import { validatePath } from '../core/tools/filesystem.js';
import { searchManager } from '../core/search-manager.js';
import { handleRunCommand } from './brc-tools.js';
import { runProgram } from '../runtime/program-runner.js';
import { codeGraph } from '../runtime/code-graph.js';
import { codeCacheStatus } from '../runtime/code-structure.js';
import { readBounded, decodeCode, sha256, atomicWrite, withFileLocks, lockKey } from '../runtime/file-safety.js';
import { AgentError, result, failure, errorCode } from '../runtime/errors.js';
import { projectIndex } from '../runtime/project-index.js';
import { activity, RETENTION_MS } from '../runtime/activity.js';
import { toolHistory } from '../core/utils/toolHistory.js';
import { operationStatus, cancelOperation } from '../runtime/operations.js';
import { checkCancelled, getCallContext, withCallContext } from '../context.js';
import {DEFAULT_READ_CHARS} from '../runtime/read-budget.js';
import {ContextReceiptSchema,sourcePageReceipt} from '../runtime/context-reuse.js';
import {recoverEditAnchor} from '../runtime/edit-recovery.js';
import {agentPerformanceStatus} from '../runtime/agent-performance.js';
import {resourceDiagnostics} from '../runtime/resource-diagnostics.js';
import {readOnlyCoalescer} from '../runtime/read-only-coalescer.js';
import {jobReuseStatus,jobHistoryPerformance} from './jobs.js';
import {harnessStateStore,semanticCacheStore,callOutcomeStore,mutationReceiptStore,jobSpillStore} from '../runtime/bounded-local-store.js';
import {automaticHashReuseStatus} from '../runtime/source-observations.js';
import {sourcePageCacheGet,sourcePageCachePut,sourcePageCacheStatus} from '../runtime/source-page-cache.js';
import {sensitive} from '../runtime/workspace.js';

const SnapshotSchema = z.object({ path:z.string().min(1), ifNoneMatch:ContextReceiptSchema, offset:z.number().int().min(0).default(0), length:z.number().int().min(1).max(2000).default(200), charOffset:z.number().int().min(0).optional(), charLength:z.number().int().min(1).max(100000).default(DEFAULT_READ_CHARS), maxChars:z.number().int().min(1000).max(100000).optional().describe('Text budget for source line reads, default 12000. Larger reads require an explicit budget; follow next for contiguous source.') });
const ContextSchema = z.object({ path:z.string().min(1), pattern:z.string().min(1), literalSearch:z.boolean().default(true), filePattern:z.string().optional(), maxResults:z.number().int().min(1).max(50).default(10), contextLines:z.number().int().min(0).max(30).default(5) });
const EditSchema = z.object({ old_string:z.string().min(1), new_string:z.string(), expected_replacements:z.number().int().min(1).max(10000).default(1) });
const EditFilesSchema = z.object({ files:z.array(z.object({ path:z.string().min(1), expected_sha256:z.string().regex(/^[a-fA-F0-9]{64}$/), edits:z.array(EditSchema).min(1).max(100) })).min(1).max(16), dryRun:z.boolean().default(false) });
const VerifySchema = z.object({ cwd:z.string().min(1), commands:z.array(z.object({ name:z.string().min(1).max(80), command:z.string().min(1).max(10000).optional(), program:z.string().min(1).max(1000).optional(), args:z.array(z.string().max(2000)).max(100).default([]) }).refine(a=>!!a.command !== !!a.program, {message:'Supply command OR program/args, not both.'})).min(1).max(5), timeout_ms:z.number().int().min(1000).max(110000).default(110000), stopOnFailure:z.boolean().default(true) });
const IndexSchema = z.object({ path:z.string().min(1), action:z.enum(['enable','refresh','query','disable']).default('query'), query:z.string().max(1000).default(''), watch:z.boolean().default(true), limit:z.number().int().min(1).max(1000).default(100) });
const CancelSchema = z.object({ callId:z.string().min(1).max(100) });
const StatusSchema = z.object({lookupCallId:z.string().min(8).max(100).optional(),performanceOnly:z.boolean().optional().describe('RAM counters only.')});
import { BatchSchema, runBatch } from '../runtime/fast-batch.js';
export { BatchSchema, runBatch };
import { cacheStatus } from '../runtime/resource-limits.js';
import { platformCapabilities } from '../runtime/platform-capabilities.js';
import { repeatFailureGuard } from '../runtime/repeat-guard.js';
import {recentMutationReceipts,mutationReceiptStatus} from '../runtime/operation-receipts.js';
import {outputSpillLimits} from '../runtime/job-output-spill.js';
import {executionKernelStatus} from '../runtime/execution-kernel.js';
import {managedChildStatus} from '../runtime/process-termination.js';
import {managedSpawnStatus} from '../runtime/managed-spawn.js';
import {operationalRetentionStatus} from '../runtime/operational-retention.js';
import {workerPlanCheckpointStatus} from '../runtime/worker-plan-checkpoints.js';
import {commandEnvironmentStatus} from '../runtime/command-environment.js';
import {callOutcomeStatus,lookupCallOutcome} from '../runtime/call-outcomes.js';
import {sourceObservationStatus} from '../runtime/source-observations.js';
import {resultPresentationStatus} from '../runtime/result-presentation.js';
import {storageIoAdmission,commandCpuAdmission,searchIoAdmission,pluginStartupAdmission} from '../runtime/resource-admission.js';
import {terminalManager} from '../core/terminal-manager.js';
import {missingFileResponse} from '../runtime/path-diagnostics.js';
import {terminalJournalStatus} from '../runtime/terminal-journal.js';
import {runningPluginIds} from '../plugins/host.js';
import {semanticTsManager} from '../runtime/semantic-ts-host.js';
import {lazyLanguageServer} from '../runtime/lazy-lsp.js';
import { connectionHealth } from '../transport/connection-health.js';
import {resultFrameTelemetry} from '../transport/result-budget.js';
import {harnessVNextStatus} from '../runtime/harness-vnext.js';
import {roundTripAcceleratorStatus} from '../runtime/roundtrip-accelerator.js';
import {codeModeScheduler} from '../runtime/code-mode-scheduler.js';
import {systemPressureStatus} from '../runtime/system-pressure.js';
import {heavyTaskPolicyStatus} from '../runtime/heavy-task-policy.js';
import {workerRollbackStatus} from '../runtime/worker-rollbacks.js';
import {projectPreflightStatus} from '../runtime/preflight-self-heal.js';
import {taskParallelismStatus} from '../runtime/task-parallelism.js';
import {recoveryCapsuleStatus,recoveryCheckpointPerformance} from '../runtime/recovery-capsule.js';
import {verificationEvidenceStatus,verificationPerformanceStatus} from '../runtime/verification-evidence.js';
import {mutationChainStatus} from '../runtime/mutation-chain.js';


export async function snapshot(file:string, offset=0, length=200, charOffset?:number, charLength=DEFAULT_READ_CHARS, maxChars?:number) {
  file=await validatePath(file);
  const bytes=await readBounded(file,8*1024*1024);
  return snapshotFromBytes(file,bytes,sha256(bytes),offset,length,charOffset,charLength,maxChars);
}
function snapshotFromBytes(file:string,bytes:Buffer,digest:string,offset:number,length:number,charOffset:number|undefined,charLength:number,maxChars?:number){
  const content=decodeCode(bytes);
  if(charOffset!==undefined) {
    const text=content.slice(charOffset,charOffset+Math.min(charLength,maxChars??charLength));
    const hasMore=charOffset+text.length<content.length;
    return {path:file,sha256:digest,sizeBytes:bytes.length,mode:'characters',
      charOffset,charLength:text.length,totalChars:content.length,text,truncated:hasMore,
      nextCharOffset:hasMore?charOffset+text.length:null,
      next:hasMore?{tool:'read_code_file',args:{path:file,charOffset:charOffset+text.length,charLength,...(maxChars?{maxChars}:{})}}:null,
      note:hasMore?'Request nextCharOffset to continue, do not treat partial source as complete.':'Character range complete.'};
  }
  const lines=content.split('\n');
  const selected=lines.slice(offset,offset+length).join('\n'),text=selected.slice(0,maxChars??DEFAULT_READ_CHARS);
  const oversized=selected.length>text.length, hasMore=oversized||offset+length<lines.length;
  let startChar=0;
  for(let i=0;i<Math.min(offset,lines.length);i++)startChar+=lines[i].length+1;
  return {path:file,sha256:digest,sizeBytes:bytes.length,offset,
    length:Math.min(length,Math.max(0,lines.length-offset)),totalLines:lines.length,text,startCharOffset:startChar,totalChars:content.length,
    truncated:hasMore,moreLines:offset+length<lines.length,
    ...(oversized?{nextCharOffset:startChar+text.length,characterTruncated:true}:{}),
    next:oversized?{tool:'read_code_file',args:{path:file,charOffset:startChar+text.length,charLength:maxChars??DEFAULT_READ_CHARS},
      note:'Continue immediately after the returned contiguous prefix; do not restart at character zero.'}:
      hasMore?{tool:'read_code_file',args:{path:file,offset:offset+length,length,...(maxChars?{maxChars}:{})}}:null};
}
async function readCodeFile(raw:unknown):Promise<ToolResult> {
 const a=SnapshotSchema.parse(raw);
 try{
  const file=await validatePath(a.path),bytes=await readBounded(file,8*1024*1024),digest=sha256(bytes);
  const receipt=sourcePageReceipt(file,digest,[a.offset,a.length,a.charOffset,a.charLength,a.maxChars]);
  if(receipt===a.ifNoneMatch)return result({path:file,sha256:digest,sizeBytes:bytes.length,receipt,notModified:true,note:'Same source page. Reuse the previously received page and its pagination; omit ifNoneMatch for full source.'});
  // Fresh access validation and raw-byte hashing ALWAYS precede reuse.
  const cacheable=!sensitive(file);
  const cached=cacheable?sourcePageCacheGet(receipt):undefined;
  if(cached)return result(cached);
  const page={...snapshotFromBytes(file,bytes,digest,a.offset,a.length,a.charOffset,a.charLength,a.maxChars),receipt};
  if(cacheable)sourcePageCachePut(receipt,page);
  return result(page);
 }
 catch(e){
  const code=errorCode(e);
  if(code==='ENOENT')return missingFileResponse(a.path);
  if(code==='EISDIR'||code==='ENOTDIR')return failure(new AgentError('CODE_SNAPSHOT_NOT_FILE',
    'read_code_file needs an existing regular source file, not a directory or invalid parent. Use list_directory to inspect the path.'));
  // Preserve real access, cancellation, policy and source errors unchanged.
  // Only unexpected unclassified snapshot errors get this scoped diagnosis.
  if(code!=='TOOL_FAILED')return failure(e);
  const reason=e instanceof Error?e.message.slice(0,300):'unknown filesystem error';
  const out=failure(new AgentError('CODE_SNAPSHOT_FAILED',
    'Source snapshot failed: '+reason+'. Check the path and file type before retrying.'));
  return {...out,structuredContent:{...out.structuredContent,
    recovery:{automaticRetry:false,
      suggestion:'Use get_file_info to verify the file exists and is readable. Use read_file for non-code documents, then retry only with a corrected path.',
      next:{tool:'get_file_info',args:{path:a.path}}}}};
 }
}

async function readCodeContext(raw:unknown):Promise<ToolResult> {
  const a=ContextSchema.parse(raw);
  const root=await validatePath(a.path);
  const started=await searchManager.startSearch({rootPath:root,pattern:a.pattern,searchType:'content',literalSearch:a.literalSearch,filePattern:a.filePattern,maxResults:a.maxResults,contextLines:0,timeout:15000,ignoreCase:false});
  const deadline=Date.now()+15000;
  try {
    while(!searchManager.readSearchResults(started.sessionId,0,0).isComplete && Date.now()<deadline) { checkCancelled();await new Promise(r=>setTimeout(r,20)); }
    const found=searchManager.readSearchResults(started.sessionId,0,a.maxResults);
    if(found.isError && !found.results.length) throw new AgentError('SEARCH_FAILED',found.error??'Search failed.');
    const grouped=new Map<string,number[]>();
    let fileCapReached=false;
    for(const hit of found.results) {
      if(hit.isContext || !hit.line)continue;
      const file=path.isAbsolute(hit.file)?hit.file:path.resolve(root,hit.file);
      if(!grouped.has(file) && grouped.size>=12){fileCapReached=true;break;}
      const positions=grouped.get(file)??[];positions.push(hit.line);grouped.set(file,positions);
    }
    const files:Record<string,unknown>[]=[];
    let budget=128000;
    for(const [file,positions] of grouped) {
      checkCancelled();
      const valid=await validatePath(file);
      const bytes=await readBounded(valid);
      const lines=decodeCode(bytes).split('\n');
      const ranges:{from:number;to:number}[]=[];
      for(const line of positions.sort((x,y)=>x-y)) {
        const from=Math.max(1,line-a.contextLines),to=Math.min(lines.length,line+a.contextLines);
        const previous=ranges.at(-1);
        if(previous && from<=previous.to+1)previous.to=Math.max(previous.to,to);else ranges.push({from,to});
      }
      const snippets=ranges.map(r=>{const text=lines.slice(r.from-1,r.to).join('\n');const shown=text.slice(0,Math.max(0,budget));budget-=shown.length;return {...r,text:shown,truncated:shown.length<text.length};});
      files.push({path:valid,sha256:sha256(bytes),matchLines:positions,snippets});
      if(budget<=0)break;
    }
    return result({files,matches:found.totalMatches,incomplete:found.wasIncomplete || !found.isComplete,truncated:fileCapReached || budget<=0 || grouped.size>files.length,note:'Line numbers are one-based. Files are read fresh after searching; hashes describe returned file snapshots, not an atomic project snapshot.'});
  } finally { searchManager.releaseSearch(started.sessionId); }
}

function editMismatch(code:string,message:string,file:string,hash:string,content:string,wanted:string,fileIndex:number,editIndex:number,actual:number){
  const hints=recoverEditAnchor(content,wanted,actual);
  const {candidateLines}=hints;
  const next={tool:'read_code_file',args:{path:file,offset:Math.max(0,(candidateLines[0]??1)-4),length:30,maxChars:6000}};
  const out=failure(new AgentError(code,message));
  out.structuredContent={...out.structuredContent,changed:false,currentSha256:hash,
    failedFileIndex:fileIndex,failedEditIndex:editIndex,actualReplacements:actual,...hints,next,
    recovery:{automaticRetry:false,retryUnchanged:false,next,
      suggestion:'No files were written. Inspect candidateWindows/currentAnchor and currentSha256; correct exact anchors and replacement indentation. If the returned context is insufficient, follow next. Candidate lines are hints, not permission to apply approximate edits.'}};
  out.content.push({type:'text',text:'CURRENT_SHA256: '+hash+'\nRECOVERY_CONTEXT: '+JSON.stringify(hints)+'\nNEXT_READ: '+JSON.stringify(next)});
  return out;
}

async function editFiles(raw:unknown):Promise<ToolResult> {
  const a=EditFilesSchema.parse(raw);
  const paths=await Promise.all(a.files.map(f=>validatePath(f.path)));
  const keys=await Promise.all(paths.map(lockKey));
  if(new Set(keys).size!==keys.length)throw new AgentError('DUPLICATE_TARGET','Only one edit entry per canonical file is allowed.');
  return withFileLocks(paths,async()=>{
    const prepared:{path:string;before:Buffer;after:Buffer;beforeHash:string;afterHash:string;safelyRebased:boolean;alreadyApplied:boolean}[]=[];
    let bytesTotal=0;
    for(let i=0;i<a.files.length;i++){
      checkCancelled();
      const f=a.files[i],before=await readBounded(paths[i]);
      bytesTotal+=before.length;
      if(bytesTotal>16*1024*1024)throw new AgentError('BATCH_TOO_LARGE','Combined edit inputs exceed 16 MiB.');
      const beforeHash=sha256(before);
      const original=decodeCode(before);
      let content=original;
      const crlf=content.includes('\r\n');
      const homogeneousCrlf=crlf&&!/(^|[^\r])\n/.test(content);
      const normalize=(s:string)=>homogeneousCrlf?s.replace(/\r?\n/g,'\r\n'):!crlf?s.replace(/\r\n/g,'\n'):s;
      const staleHash=beforeHash!==f.expected_sha256.toLowerCase();
      let safelyRebased=false;
      let alreadyApplied=true;
      for(const [editIndex,e] of f.edits.entries()){
        const old=normalize(e.old_string),next=normalize(e.new_string);
        const parts=content.split(old),count=parts.length-1;
        if(count===e.expected_replacements){
          content=parts.join(next);
          alreadyApplied=false;
          if(staleHash)safelyRebased=true;
        }else if(count===0){
          const nextCount=next.length?content.split(next).length-1:0;
          if(!staleHash||!next.length||nextCount!==e.expected_replacements)
            return editMismatch(staleHash?'FILE_CONFLICT':'EDIT_MISMATCH',
              `File ${i+1}: source changed and the exact edit cannot be proven safe (expected ${e.expected_replacements} old matches, found 0; replacement matches ${nextCount}). No files were written.`,
              paths[i],beforeHash,original,old,i,editIndex,count);
        }else{
          return editMismatch(staleHash?'FILE_CONFLICT':'EDIT_MISMATCH',
            `File ${i+1}: expected ${e.expected_replacements} matches, found ${count}. No files were written.`,
            paths[i],beforeHash,original,old,i,editIndex,count);
        }
        if(Buffer.byteLength(content)>8*1024*1024)throw new AgentError('FILE_TOO_LARGE','Edited file would exceed 8 MiB.');
      }
      const after=Buffer.from(content,'utf8');
      prepared.push({path:paths[i],before,after,beforeHash,afterHash:sha256(after),
        safelyRebased,alreadyApplied});
    }
    const committed:typeof prepared=[];
    try {
      if(!a.dryRun)for(const f of prepared){
        checkCancelled();
        if(f.alreadyApplied)continue;
        await atomicWrite(f.path,f.after,f.beforeHash);
        committed.push(f);projectIndex.invalidate(f.path);codeGraph.invalidate(f.path);
      }
    }catch(err){
      const rollbackConflicts:string[]=[];
      for(const f of committed.reverse()){
        try{await atomicWrite(f.path,f.before,f.afterHash,true);}catch{rollbackConflicts.push(f.path);}
        projectIndex.invalidate(f.path);codeGraph.invalidate(f.path);
      }
      const out=failure(err,getCallContext()?.id);
      out.structuredContent={...out.structuredContent,rolledBack:committed.length-rollbackConflicts.length,rollbackConflicts,requiresReview:rollbackConflicts.length>0};
      out.content.push({type:'text',text:JSON.stringify({rolledBack:committed.length-rollbackConflicts.length,rollbackConflicts})});
      return out;
    }
    return result({dryRun:a.dryRun,files:prepared.map((f,i)=>({path:f.path,beforeSha256:f.beforeHash,afterSha256:f.afterHash,changed:f.beforeHash!==f.afterHash,
      safelyRebasedFromStaleHash:f.safelyRebased,alreadyApplied:f.alreadyApplied,
      hunks:a.files[i].edits.map((e,index)=>({index,expectedReplacements:e.expected_replacements,
        beforePreview:e.old_string.slice(0,240),afterPreview:e.new_string.slice(0,240),
        truncated:e.old_string.length>240||e.new_string.length>240}))})),atomicity:'Each file replacement is atomic. Multi-file updates validate all exact anchors against the currently locked files first; stale hashes are accepted only when every requested replacement is still uniquely provable or already applied. Commit failures attempt conflict-aware rollback; not crash-atomic across files.'});
  });
}

async function verifyProject(raw:unknown):Promise<ToolResult>{
  const a=VerifySchema.parse(raw);
  const cwd=await validatePath(a.cwd);
  const started=Date.now(),steps:Record<string,unknown>[]=[];
  let failed=false;
  for(const step of a.commands){
    checkCancelled();
    const remaining=a.timeout_ms-(Date.now()-started);
    if(remaining<=0){failed=true;steps.push({name:step.name,status:'TIMEOUT',executed:false});break;}
    const out=step.program?await runProgram(step.program,step.args,cwd,remaining):await handleRunCommand({cwd,command:step.command,timeout_ms:remaining,maxOutputChars:20000});
    const structured=(out as unknown as ToolResult).structuredContent??{};
    const passed=!out.isError && structured.exitCode===0;
    failed ||= !passed;
    steps.push({name:step.name,passed,...structured,output:out.content});
    if(!passed && a.stopOnFailure)break;
  }
  return result({passed:!failed,steps,skipped:a.commands.length-steps.length,durationMs:Date.now()-started},failed);
}


export const CODING_TOOL_HANDLERS:Record<string,(args:Record<string,unknown>)=>Promise<ToolResult>>={
  read_code_file:readCodeFile,read_code_context:readCodeContext,edit_files:editFiles,verify_project:verifyProject,
  project_index:async raw=>{const a=IndexSchema.parse(raw);return result(await projectIndex.manage(a.path,a.action,a.query,a.watch,a.limit));},
  agent_status:async raw=>{
    const a=StatusSchema.parse(raw);
    // A call's durable metadata is queried separately from the large live
    // diagnostics. This never replays an execution or returns old tool output.
    if(a.lookupCallId)return result({...await lookupCallOutcome(a.lookupCallId)});
    if(a.performanceOnly){const reuse=readOnlyCoalescer.status();return result({resourceDiagnostics:resourceDiagnostics(),performance:agentPerformanceStatus(),reuse:{readStarted:reuse.started,readJoined:reuse.joined,bypassedForMutation:reuse.bypassedForMutation,jobs:jobReuseStatus()},recovery:recoveryCheckpointPerformance(),verification:verificationPerformanceStatus(),preflight:projectPreflightStatus(),storage:{harness:harnessStateStore.telemetry(),semantic:semanticCacheStore.telemetry(),jobs:jobHistoryPerformance(),callOutcomes:callOutcomeStore.telemetry(),mutationReceipts:mutationReceiptStore.telemetry(),jobOutput:jobSpillStore.telemetry(),admission:storageIoAdmission.status()},hashReuse:automaticHashReuseStatus(),terminalOutput:terminalManager.outputWaitStatus(),sourcePageCache:sourcePageCacheStatus()});}
    return result({resourceDiagnostics:resourceDiagnostics(),callOutcomes:callOutcomeStatus(),operations:operationStatus(),latency:activity.metrics(),executionKernel:executionKernelStatus(),loopGuard:repeatFailureGuard.status(),workerPlanCheckpoints:workerPlanCheckpointStatus(),commandEnvironment:commandEnvironmentStatus(),sourceObservations:sourceObservationStatus(),sourcePageCache:sourcePageCacheStatus(),performance:agentPerformanceStatus(),resultPresentation:resultPresentationStatus(),responseWire:resultFrameTelemetry(),resourceLanes:{cpu:commandCpuAdmission.status(),searchIo:searchIoAdmission.status(),pluginStartup:pluginStartupAdmission.status()},commandCpuBudget:commandCpuAdmission.status(),
    managedActivity:{terminalSessions:terminalManager.listActiveSessions().length,
      ripgrepProcesses:searchManager.getActiveSessionCount(),
      searchDedup:searchManager.dedupStatus(),
      terminalJournal:terminalJournalStatus(),parserWorkers:codeCacheStatus().parser.workers,
      semanticWorker:semanticTsManager.status().activeProcess?1:0,
      polyglotLanguageServer:lazyLanguageServer.status(),pluginConnections:runningPluginIds().length,
      ownedChildLifecycle:managedChildStatus(),managedSpawn:managedSpawnStatus(),operationalRetention:operationalRetentionStatus(),
      note:'Counts are internal manager observations; plugins may be remote and the numbers are not a complete Windows process-tree or RSS inventory.'},
    receipts:{...mutationReceiptStatus(),recent:await recentMutationReceipts(8)},outputSpill:outputSpillLimits(),resources:cacheStatus(),indexedProjects:projectIndex.status(),codeGraphs:codeGraph.status(),harnessVNext:await harnessVNextStatus(),codeModeConcurrency:codeModeScheduler.status(),liveSystemPressure:systemPressureStatus(),heavyTaskPolicy:heavyTaskPolicyStatus(),taskParallelism:taskParallelismStatus(),preflightSelfHeal:projectPreflightStatus(),workerRollbacks:await workerRollbackStatus(),recoveryCapsules:await recoveryCapsuleStatus(),verificationEvidence:await verificationEvidenceStatus(),mutationChain:await mutationChainStatus(),roundTripAccelerator:await roundTripAcceleratorStatus(),parserCache:codeCacheStatus(),logging:{mode:"1MiB-live-plus-5MiB-sanitized-tool-history",
      retainedActivity:activity.status(),toolHistory:toolHistory.getStats(),
      persistent:process.env.BRC_ERROR_LOG==='1',
      failedToolLog:{enabled:process.env.BRC_ERROR_LOG==='1',path:failureLogPath(),maxEntries:100,rotation:false,
        contents:'Last 100 failures total only. No backup, paths, arguments, file content or credentials.'}},
    recentFailures:activity.recent().filter(e=>e.phase==='ERROR').slice(-12).map(e=>({
      timestamp:e.timestamp,tool:e.tool,code:e.code,durationMs:e.ms,reason:failureReason(e.tool??'',e.code??'TOOL_FAILED')})),
    platform:platformCapabilities(),transport:connectionHealth.snapshot(),
    diagnostics:{dropped:activity.dropped,ioErrors:activity.ioErrors},memoryBytes:process.memoryUsage().rss,
    agentWorkflow:DEFAULT_WORKFLOW,playwrightSession:playwrightPolicy.status()});
  },
  cancel_operation:async raw=>{const a=CancelSchema.parse(raw);if(a.callId===getCallContext()?.id)throw new AgentError('INVALID_ARGUMENT','A cancellation call cannot cancel itself.');return result({callId:a.callId,cancelRequested:cancelOperation(a.callId),note:'Cancellation is cooperative. Commands/searches are stopped; completed edits are not undone. Interactive start_process sessions require force_terminate.'});},
};
export function buildCodingToolDefinitions():ToolDefinition[]{
  const defs:{name:string;description:string;schema:z.ZodTypeAny;readOnly?:boolean}[]=[
    {name:'read_code_file',schema:SnapshotSchema,readOnly:true,description:'UTF-8 source (8 MiB max), zero-based offset/length, full-file SHA-256. For long lines use charOffset/charLength (100000 max); follow next until complete. Use receipt as ifNoneMatch only for a previously received page. Verify fresh source/hash before edits.'},
    {name:'read_code_context',schema:ContextSchema,readOnly:true,description:'Search code with ripgrep then return fresh surrounding snippets and file hashes in ONE call. Respects ignored files, directory policy and global result limits. Searches are literal by default.'},
    {name:'edit_files',schema:EditFilesSchema,description:'Hash-checked exact patch: 1-16 UTF-8 files, 100 hunks/file. Validate all, atomic per-file replace, conflict-aware rollback; not crash-atomic across files. dryRun previews. On mismatch inspect candidateWindows/currentAnchor/currentSha256; never guess an edit.'},
    {name:'batch_tools',schema:BatchSchema,description:'Up to 64 mixed operations in one call. Auto overlaps consecutive reads (4 max), orders write barriers; parallel is read-only. No nested batches or shell/config tools. Bounded output; earlier writes are not rolled back.'},
    {name:'verify_project',schema:VerifySchema,description:'Sequential explicit checks, total timeout, stop-on-failure. command OR program/args per step. Exit codes and bounded output; shell policy applies; never invents commands.'},
    {name:'project_index',schema:IndexSchema,readOnly:true,description:'RAM filename index: 4 roots, 20000 names each. enable/refresh/query/disable. Watch invalidation, 5-minute refresh, 30-second fallback without watcher. Reports partial/stale results; source reads remain fresh.'},
    {name:'agent_status',schema:StatusSchema,readOnly:true,description:'Active/queued work, RAM, latency and connection health. lookupCallId returns durable outcome metadata only, not delivery proof, full output or replay authorization. No stored arguments/source.'},
    {name:'cancel_operation',schema:CancelSchema,description:'Request cancellation by callId from agent_status. Cancels queued jobs and cooperative running commands/searches. Does not undo finished writes or terminate independent interactive sessions.'},
  ];
  return defs.map(d=>({name:d.name,description:d.description,inputSchema:zodToJsonSchema(d.schema),annotations:{title:d.name,readOnlyHint:!!d.readOnly,...(!d.readOnly?{destructiveHint:true}:{} )}}));
}
