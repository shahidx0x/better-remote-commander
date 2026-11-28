/**
 * BRC agent tool dispatcher: name -> handler, ported from upstream server.ts CallTool switch.
 * Returns MCP-shaped results; errors become { isError: true } text blocks (never throws).
 */
import * as handlers from './core/handlers/index.js';
import { getConfig, setConfigValue } from './core/tools/config.js';
import { getUsageStats } from './core/tools/usage.js';
import { buildToolDefinitions, EXCLUDED_TOOLS, type ToolDefinition } from './core/tool-definitions.js';
import { addToolChoice } from './tool-routing.js';
import { BRC_TOOL_HANDLERS, buildBrcToolDefinitions } from './tools/brc-tools.js';
import { JOB_TOOL_HANDLERS, buildJobToolDefinitions, setJobToolExecutor } from './tools/jobs.js';
import { PLUGIN_TOOL_HANDLERS, buildPluginToolDefinitions } from './tools/plugin-tools.js';
import { AST_GREP_TOOL_HANDLERS, buildAstGrepToolDefinitions } from './tools/ast-grep.js';
import type { ToolResult } from 'brc-shared';
import type { ServerResult } from './core/types.js';
import { randomUUID } from 'node:crypto';
import { WORKER_TOOL_HANDLERS, buildWorkerToolDefinitions } from './tools/worker-tools.js';
import { workerCoordinator } from './runtime/worker-coordination.js';
import { DEVELOPER_TOOL_HANDLERS, buildDeveloperToolDefinitions } from './tools/developer-tools.js';
import { reclaimCaches, markToolStarted, markToolFinished } from './runtime/resource-limits.js';
import { CODING_TOOL_HANDLERS, buildCodingToolDefinitions, runBatch } from './tools/coding-tools.js';
import {LSP_TOOL_HANDLERS,buildLspToolDefinitions} from './tools/lsp-tools.js';
import {PATCH_TOOL_HANDLERS,buildPatchToolDefinitions} from './tools/patch-tools.js';
import {CODE_MODE_TOOL_HANDLERS,buildCodeModeToolDefinitions,setCodeModeToolExecutor} from './tools/code-mode-tools.js';
import { activity, activityAction } from './runtime/activity.js';
import { traceToolArguments, traceToolResult } from './runtime/tool-trace.js';
import { mymcpCallPreview, mymcpResultPreview } from './runtime/mymcp-console.js';
import { toolHistory } from './core/utils/toolHistory.js';
import { summarizeCommandActivity } from './runtime/command-log-summary.js';
import { summarizeToolOutcome } from './runtime/log-outcome.js';
import { recordToolFailure, failureReason } from './runtime/failure-log.js';
import { POLYGLOT_TOOL_HANDLERS, buildPolyglotToolDefinitions } from './tools/polyglot-tools.js';
import { codeGraph } from './runtime/code-graph.js';
import { EXPERT_TOOL_HANDLERS, buildExpertToolDefinitions } from './tools/expert-tools.js';
import { AgentError, failure, result } from './runtime/errors.js';
import {deferredProfileEnabled,deferredToolDefinitions,discoverNativeTools,DEFERRED_TOOL_NAMES} from './runtime/deferred-tool-catalog.js';
import { assertHash, readBounded, sha256, decodeCode } from './runtime/file-safety.js';
import { validatePath } from './core/tools/filesystem.js';
import { projectIndex } from './runtime/project-index.js';
import { getCallContext, withCallContext, checkCancelled } from './context.js';
import { isTermuxRuntime, availableOnTermux } from './runtime/platform-capabilities.js';
import { repeatFailureGuard } from './runtime/repeat-guard.js';
import {executeToolKernel,attachExecutionOutcome,classifyExecution,trackExecutionOutcome,type ExecutionKind} from './runtime/execution-kernel.js';
import {requireSourceObservation,sourceObservationMode,automaticSourcePrecondition,noteAutomaticHashReuse} from './runtime/source-observations.js';
import {compactDuplicatedToolText} from './runtime/result-presentation.js';
import {readOnlyCoalescer} from './runtime/read-only-coalescer.js';
import {recordToolPerformance} from './runtime/agent-performance.js';
import {SOURCE_BUFFER_TOOLS,withSourceBufferScope} from './runtime/memory-admission.js';
import {invalidateSemanticProject} from './runtime/semantic-project-search.js';
import {inferProjectAffinity,invalidateProjectAffinity} from './runtime/project-affinity.js';
import {runProjectPreflight} from './runtime/preflight-self-heal.js';
import {classifyHeavyCodeModeTask} from './runtime/heavy-task-policy.js';
import {isTrackedMutation,recordProjectMutation,recordProjectVerification,completedVerification,
  getVerificationEvidence} from './runtime/verification-evidence.js';
import {recordMutationChain,linkMutationChainVerification} from './runtime/mutation-chain.js';

type Args = Record<string, unknown>;
type Handler = (args: Args) => Promise<unknown>;

const TOOL_HANDLERS: Map<string, Handler> = new Map<string, Handler>([
  ['get_config', () => getConfig()],
  ['set_config_value', (a) => setConfigValue(a)],
  ['get_usage_stats', async () => ({content:[{type:'text',text:JSON.stringify({persistent:false,tools:activity.metrics()})}]})],
  ['get_recent_tool_calls', (a) => handlers.handleGetRecentToolCalls(a)],
  ['start_process', (a) => handlers.handleStartProcess(a)],
  ['read_process_output', (a) => handlers.handleReadProcessOutput(a)],
  ['interact_with_process', (a) => handlers.handleInteractWithProcess(a)],
  ['force_terminate', (a) => handlers.handleForceTerminate(a)],
  ['list_sessions', () => handlers.handleListSessions()],
  ['list_processes', () => handlers.handleListProcesses()],
  ['kill_process', (a) => handlers.handleKillProcess(a)],
  ['read_file', (a) => handlers.handleReadFile(a)],
  ['read_multiple_files', (a) => handlers.handleReadMultipleFiles(a)],
  ['write_file', (a) => handlers.handleWriteFile(a)],
  ['write_pdf', (a) => handlers.handleWritePdf(a)],
  ['create_directory', (a) => handlers.handleCreateDirectory(a)],
  ['list_directory', (a) => handlers.handleListDirectory(a)],
  ['move_file', (a) => handlers.handleMoveFile(a)],
  ['prepare_file_transfer', (a) => handlers.handlePrepareFileTransfer(a)],
  ['send_file_transfer', (a) => handlers.handleSendFileTransfer(a)],
  ['receive_file_transfer', (a) => handlers.handleReceiveFileTransfer(a)],
  ['get_file_info', (a) => handlers.handleGetFileInfo(a)],
  ['edit_block', (a) => handlers.handleEditBlock(a)],
  ['start_search', (a) => handlers.handleStartSearch(a)],
  ['get_more_search_results', (a) => handlers.handleGetMoreSearchResults(a)],
  ['stop_search', (a) => handlers.handleStopSearch(a)],
  ['list_searches', () => handlers.handleListSearches()],
  // BRC-native tools
  ...Object.entries(BRC_TOOL_HANDLERS),
  ...Object.entries(JOB_TOOL_HANDLERS),
  ...Object.entries(PLUGIN_TOOL_HANDLERS),
  ...Object.entries(AST_GREP_TOOL_HANDLERS),
  ...Object.entries(CODING_TOOL_HANDLERS),
  ...Object.entries(LSP_TOOL_HANDLERS),
  ...Object.entries(PATCH_TOOL_HANDLERS),
  ...Object.entries(CODE_MODE_TOOL_HANDLERS),
  ...Object.entries(EXPERT_TOOL_HANDLERS),
  ...Object.entries(POLYGLOT_TOOL_HANDLERS),
  ...Object.entries(DEVELOPER_TOOL_HANDLERS),
  ...Object.entries(WORKER_TOOL_HANDLERS),
  ['batch_tools', (a) => runBatch(a, callTool)],
  ['discover_tools', async a => result(discoverNativeTools(a,fullToolCatalog()))],
  ['invoke_tool', async a => {
    const name=a.name,args=a.args;
    if(typeof name!=='string'||!name||name.length>120||DEFERRED_TOOL_NAMES.has(name)||
      EXCLUDED_TOOLS.has(name)||!fullToolCatalog().some(t=>t.name===name))
      throw new AgentError('UNKNOWN_TOOL','Unknown or unavailable tool name. Use discover_tools to find the native tool.');
    if(!args||typeof args!=='object'||Array.isArray(args))
      throw new AgentError('INVALID_ARGUMENT','invoke_tool requires args to be an object.');
    // The original dispatcher is called recursively so its mutation guards,
    // scope checks, source hashes, cancellation and receipts remain active.
    return callTool(name,args as Args);
  }],
]);

let cachedDefs: ToolDefinition[] | null = null;
let cachedDeferredDefs: ToolDefinition[] | null = null;

function fullToolCatalog(): ToolDefinition[] {
  if (!cachedDefs) {
    cachedDefs = [...buildToolDefinitions(), ...buildBrcToolDefinitions(), ...buildJobToolDefinitions(), ...buildPluginToolDefinitions(), ...buildAstGrepToolDefinitions(), ...buildCodingToolDefinitions(), ...buildLspToolDefinitions(), ...buildPatchToolDefinitions(), ...buildCodeModeToolDefinitions(), ...buildExpertToolDefinitions(), ...buildPolyglotToolDefinitions(), ...buildDeveloperToolDefinitions(), ...buildWorkerToolDefinitions()]
      .filter((t) => TOOL_HANDLERS.has(t.name) && !EXCLUDED_TOOLS.has(t.name))
      .filter(t => process.env.BRC_TOOL_PROFILE !== 'coding' || !['write_pdf','prepare_file_transfer','send_file_transfer','receive_file_transfer','get_recent_tool_calls','get_usage_stats'].includes(t.name))
      .filter(t => !isTermuxRuntime() || availableOnTermux(t.name))
      .map(addToolChoice);
  }
  return cachedDefs;
}

export function listTools(): ToolDefinition[] {
  // Opt-in for clients that accept an indirect two-tool discovery contract.
  // Full native names/schemas/handlers are preserved for normal clients.
  if(deferredProfileEnabled())return cachedDeferredDefs??=deferredToolDefinitions();
  return fullToolCatalog();
}

export function hasTool(name: string): boolean {
  return TOOL_HANDLERS.has(name) && (!isTermuxRuntime() || availableOnTermux(name));
}


/**
 * A stale hash can be safely refreshed only for explicit text substitutions
 * whose exact anchors still match once each in the current source. This never
 * applies to whole-file writes or structured edits. atomicWrite still enforces
 * the refreshed full-file hash before committing.
 */
async function rebaseUnambiguousEditBlock(file:string,args:Args):Promise<string|null>{
  if((args.range!==undefined && args.range!=='') ||
     (args.content!==undefined && args.content!==''))return null;
  const steps=Array.isArray(args.edits)?args.edits:
    (typeof args.old_string==='string'?[args]:[]);
  if(steps.length<1||steps.length>20)return null;
  let bytes:Buffer, source:string;
  try{
    bytes=await readBounded(file,32*1024*1024);
    source=decodeCode(bytes);
  }catch{return null;}
  const newline=source.includes('\r\n')?'\r\n':'\n';
  const normalize=(s:string)=>s.replace(/\r?\n/g,newline);
  for(const step of steps){
    if(!step||typeof step!=='object')return null;
    const edit=step as {old_string?:unknown;new_string?:unknown;expected_replacements?:unknown};
    if(typeof edit.old_string!=='string'||typeof edit.new_string!=='string'||
      edit.old_string.length<12 || (edit.expected_replacements??1)!==1)return null;
    const needle=normalize(edit.old_string),replacement=normalize(edit.new_string);
    const at=source.indexOf(needle);
    if(at===-1 || source.indexOf(needle,at+needle.length)!==-1)return null;
    source=source.slice(0,at)+replacement+source.slice(at+needle.length);
  }
  return sha256(bytes);
}

/** A rejected stale edit is a read-only operation: return an actual current
 * SHA-256 and a bounded, actionable read window, not a generic retry hint.
 * No text is logged or guessed into a new mutation.
 */
async function staleEditFailure(file:string,args:Args,err:AgentError):Promise<ToolResult>{
  const base=failure(err);
  let currentSha256:string|undefined;
  let exactAnchorMatches:number|undefined;
  const candidateLines:number[]=[];
  let nextOffset=0;
  try{
    const data=await readBounded(file,8*1024*1024);
    currentSha256=sha256(data);
    const content=decodeCode(data);
    const steps=Array.isArray(args.edits)?args.edits:[args];
    const first=steps[0] as {old_string?:unknown}|undefined;
    if(typeof first?.old_string==='string'&&first.old_string.length){
      const newline=content.includes('\r\n')?'\r\n':'\n';
      const needle=first.old_string.replace(/\r?\n/g,newline);
      let pos=0,count=0;
      while(count<2){
        const at=content.indexOf(needle,pos);
        if(at<0)break;
        count++;pos=at+Math.max(1,needle.length);
      }
      exactAnchorMatches=count;
      const probe=first.old_string.split(/\r?\n/).map(s=>s.trim()).find(s=>s.length>=6)?.slice(0,80);
      if(probe){
        let pos=0;
        while(candidateLines.length<5){
          const at=content.indexOf(probe,pos);
          if(at<0)break;
          let line=1,from=0;
          while(true){const e=content.indexOf('\n',from);if(e<0||e>=at)break;line++;from=e+1;}
          candidateLines.push(line);
          pos=at+probe.length;
        }
      }
      if(candidateLines.length)nextOffset=Math.max(0,candidateLines[0]-5);
    }
  }catch{/* Path/encoding was changed or became too large; a read tool remains the safe remedy. */}
  const next={tool:'read_code_file',args:{path:file,offset:nextOffset,length:24}};
  const suggestion='The source changed since the supplied SHA-256. Read the current version and examine the exact target before resubmitting; do not replay the unchanged edit. '+
    (exactAnchorMatches===0?'The original text is no longer present. ':
      exactAnchorMatches===2?'The original anchor is not unique. ':'')+
    'Use read_code_file at the suggested offset, then use the returned SHA-256.';
  const modelText='FILE_CONFLICT: no edit was committed.\n'+
    (currentSha256?'CURRENT_SHA256: '+currentSha256+'\n':'')+
    (exactAnchorMatches!==undefined?'EXACT_ANCHOR_MATCHES: '+(exactAnchorMatches===2?'2 or more':exactAnchorMatches)+'\n':'')+
    (candidateLines.length?'CANDIDATE_LINES: '+candidateLines.join(', ')+'\n':'')+
    'NEXT: read_code_file('+JSON.stringify(next.args)+')\n'+suggestion;
  return {...base,content:[{type:'text',text:modelText}],
    structuredContent:{...base.structuredContent,changed:false,
      ...(currentSha256?{currentSha256}:{}),
      ...(exactAnchorMatches!==undefined?{exactAnchorMatches}:{}),
      candidateLines,next,
      recovery:{suggestion,automaticRetry:false,next,hasSafeAutomaticRebase:false}}};
}

function safeCommandDiagnostic(cause:unknown):string{
  if(typeof cause!=='string')return 'NONZERO_EXIT';
  if(cause==='Git was executed outside a repository.')return 'GIT_NOT_REPOSITORY';
  if(cause==='Project dependencies or runtime module resolution failed.')return 'MODULE_RESOLUTION';
  if(cause==='An executable or shell command could not be found.')return 'EXECUTABLE_NOT_FOUND';
  if(cause==='Windows PowerShell 5.1 rejected && / || command chaining.')return 'SHELL_CHAIN_SYNTAX';
  return 'NONZERO_EXIT';
}

const MUTATIONS = new Set(['write_file','edit_block','delete_file','move_file','create_directory','write_pdf']);
const RECEIPT_ONLY_MUTATIONS=new Set(['edit_files','apply_patch','workspace_batch','edit_code_ranges','replace_symbol',
  'worker_patch','worker_integrate','call_plugin_tool','code_mode','git_stage','git_commit','git_push']);
const SEMANTIC_INVALIDATING_MUTATIONS=new Set([
  'write_file','edit_block','delete_file','move_file','create_directory',
  'edit_files','apply_patch','workspace_batch','edit_code_ranges','replace_symbol','worker_integrate'
]);
const PREFLIGHT_MUTATIONS=new Set([
  ...MUTATIONS,...SEMANTIC_INVALIDATING_MUTATIONS,'git_stage','git_commit','git_push'
]);
let readOnlyToolCache:Set<string>|null=null;
function executionKindForTool(name:string):ExecutionKind{
  if(MUTATIONS.has(name))return 'filesystem_mutation';
  if(RECEIPT_ONLY_MUTATIONS.has(name))return 'external_mutation';
  // Tool catalog schemas are stable during this agent process. Derive this
  // once instead of scanning all advertised tool metadata on every call.
  if(!readOnlyToolCache)readOnlyToolCache=new Set(fullToolCatalog()
    .filter(t=>t.annotations?.readOnlyHint===true).map(t=>t.name));
  return readOnlyToolCache.has(name)?'read':'external_mutation';
}
export async function callTool(name: string, args: Args): Promise<ToolResult> {
  const parent=getCallContext();
  if(!parent)return withCallContext({id:randomUUID(),client:null,remote:false},()=>callTool(name,args));
  reclaimCaches();
  markToolStarted();
  try {
  const start=performance.now();
   const action=activityAction(name,args);
  const logMode=activity.getConsoleMode();
  activity.tool('START',name,parent.id,undefined,undefined,action,undefined,
    logMode==='mymcp'?mymcpCallPreview(name,args,parent.client,parent.remote,parent.specialist):
      logMode==='verbose'?traceToolArguments(name,args):undefined);
  let out:ToolResult;
  let projectAffinity:string|undefined;
  let mutationTargets:string[]=[];
  try{
    const handler=TOOL_HANDLERS.get(name);
    args=args??{};
    const preflight=async()=>{
      checkCancelled();
      if(!handler || EXCLUDED_TOOLS.has(name))throw new AgentError('UNKNOWN_TOOL',`Unknown tool: ${name}`);
      if(isTermuxRuntime()&&!availableOnTermux(name))throw new AgentError('UNSUPPORTED_ON_TERMUX',
        `${name} needs a desktop/native feature unavailable on Android/Termux (Bionic). Use a supported file, search or terminal tool on this device, or run it on a desktop agent.`);
      await workerCoordinator.guardFileMutation(name,args);
      projectAffinity=await inferProjectAffinity(args).catch(()=>undefined);
      if(projectAffinity){
        const heavy=!!classifyHeavyCodeModeTask(name,args,'direct');
        if(heavy||PREFLIGHT_MUTATIONS.has(name)){
          const readiness=await runProjectPreflight(projectAffinity,heavy?'heavy':'mutation');
          if(heavy&&!readiness.safeForHeavy)
            throw new AgentError('PREFLIGHT_BLOCKED','Heavy-task preflight failed: '+readiness.warnings.join(' ').slice(0,500),true);
          if(!heavy&&!readiness.safeToMutate)
            throw new AgentError('PREFLIGHT_BLOCKED','Mutation preflight failed: '+readiness.warnings.join(' ').slice(0,500),true);
        }
      }
    };
    let atomicMutationPaths:readonly string[]|undefined;
    const invokeHandler=(callArgs:Args)=>{
      const invoke=()=>SOURCE_BUFFER_TOOLS.has(name)?withSourceBufferScope(async()=>await handler!(callArgs) as ToolResult):handler!(callArgs) as Promise<ToolResult>;
      return atomicMutationPaths?withCallContext({...getCallContext()??parent,atomicMutationPaths},invoke):invoke();
    };
    const perform=async()=>{
      checkCancelled();
      // Idempotent appends reconcile a previously completed operation before
      // comparing the caller's original pre-write hash. Ordinary writes keep
      // the existing optimistic hash checks and strict observation policy.
      const replayableAppend=name==='write_file'&&args.mode==='append'&&
        typeof args.append_id==='string';
      const freshHash=replayableAppend?undefined:await automaticSourcePrecondition(name,args);
      if(freshHash)args={...args,expected_sha256:freshHash.sha256};
      if(!replayableAppend)await requireSourceObservation(name,args);
      if((name==='write_file'||name==='edit_block')&&!replayableAppend&&args.expected_sha256!==undefined){
        if(typeof args.expected_sha256!=='string'||!/^[a-fA-F0-9]{64}$/.test(args.expected_sha256))throw new AgentError('INVALID_ARGUMENT','expected_sha256 must be 64 hex characters.');
        const target=args.file_path??args.path;
        if(typeof target!=='string')throw new AgentError('INVALID_ARGUMENT','A file path is required for expected_sha256.');
        const validated = await validatePath(target);
        let checkedHash=args.expected_sha256;
        let rebased=false;
        try {
          // Reuse the digest just computed from exact source bytes inside
          // this write lock, only for atomic replacement. Append/non-atomic
          // paths and explicit caller hashes keep their separate check.
          const same= freshHash&&(process.platform==='win32'?freshHash.path.toLowerCase()===validated.toLowerCase():freshHash.path===validated);
          if(freshHash&&!same)throw new AgentError('PATH_CHANGED','Source path changed after automatic hash observation. No write was made.');
          if(same&&name==='write_file'&&args.mode==='rewrite')noteAutomaticHashReuse();
          else await assertHash(validated,checkedHash);
        } catch (err) {
          if(!(err instanceof AgentError) || err.code!=='FILE_CONFLICT')throw err;
          // Only exact, unique, short text edits may be safely rebased in auto
          // and legacy modes. Strict mode never overrides a caller's stale hash.
          if(name!=='edit_block')throw err;
          if(sourceObservationMode()==='strict')return await staleEditFailure(validated,args,err);
          const latestHash=await rebaseUnambiguousEditBlock(validated,args);
          if(!latestHash)return await staleEditFailure(validated,args,err);
          checkedHash=latestHash;
          rebased=true;
        }
        // Keep the validated hash authoritative for the whole mutation.
        return withCallContext({...parent,writePrecondition:{path:validated,sha256:checkedHash}},async()=>{
          const response=await invokeHandler(args);
          if(!rebased||response.isError)return response;
          return {...response,
            content:[...response.content,{type:'text' as const,text:'[BRC] Stale hash safely refreshed: all exact text anchors were unique; unrelated changes were preserved.'}],
            structuredContent:{...response.structuredContent,autoRebasedFromStaleHash:true}};
        });
      }
      // Only direct native source reads share execution, never commands,
      // mutable status or output cursors. Each subscriber independently
      // validates the path before joining and before receiving its result.
      // A distinct namespace avoids joining Code Mode's different result type.
      if(!parent.depth&&name==='read_code_file'&&typeof args.path==='string'&&process.env.BRC_DIRECT_READ_COALESCE!=='0'){
        const original=args.path,canonical=await validatePath(original).catch(()=>undefined);
        // Preserve native missing-file and permission recovery diagnostics.
        if(!canonical)return await invokeHandler(args);
        const same=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
        const callArgs={...args,path:canonical};
        const shared=await readOnlyCoalescer.run(name,callArgs,parent.signal,
          signal=>withCallContext({...parent,signal},()=>invokeHandler(callArgs)),'direct-native',canonical);
        checkCancelled();
        if(!shared.value.isError&&!same(await validatePath(original),canonical))throw new AgentError('FILE_CHANGED','Source path changed during shared read; request a fresh read.');
        return shared.value;
      }
      return await invokeHandler(args);
    };
    const kind=executionKindForTool(name);
    mutationTargets=kind==='filesystem_mutation'
      ?[args.file_path,args.path,args.source,args.destination,args.outputPath]
        .filter((p):p is string=>typeof p==='string'&&!!p)
      :[];
    let semanticTargets:string[]|undefined;
    const freshnessBarrier=kind==='filesystem_mutation'||SEMANTIC_INVALIDATING_MUTATIONS.has(name)||['run_command','start_process','interact_with_process','set_config_value','git_stage','git_commit','git_push','call_plugin_tool'].includes(name);
    let releaseBarrier:(()=>void)|undefined;
    if(freshnessBarrier){
      // Scope only exact, atomic source-edit tools. Arbitrary commands,
      // append, format handlers and structural edits retain the global barrier.
      let scope:string[]|undefined;
      if(['edit_files','edit_code_ranges','replace_symbol'].includes(name)){
        const raw=name==='edit_files'&&Array.isArray(args.files)?args.files.map(f=>(f as {path?:unknown})?.path):[args.path];
        if(raw.length&&raw.length<=50&&raw.every(p=>typeof p==='string')){
          const paths=await Promise.all(raw.map(p=>validatePath(p as string).catch(()=>undefined)));
          if(paths.every((p):p is string=>!!p&&!/(?:^|[\\/])(?:\.git|\.gitignore|\.ignore|\.rgignore|\.gitmodules|package\.json|pnpm-workspace\.yaml|pyproject\.toml|Cargo\.toml|go\.mod|deno\.json|composer\.json|tsconfig[^\\/]*\.json|jsconfig[^\\/]*\.json)(?:[\\/]|$)/i.test(p)))scope=paths;
        }
      }
      if(scope){atomicMutationPaths=scope;releaseBarrier=readOnlyCoalescer.beginScopedMutation(scope);}
      else{readOnlyCoalescer.beginMutation();releaseBarrier=()=>readOnlyCoalescer.endMutation();}
    }
    try{
      // Nested/batched tools may share the remote call ID. Give each
      // individual execution a unique receipt identity to avoid collisions.
      // The public MCP callId remains the original parent's ID.
      out=await executeToolKernel({name,callId:parent.id+':'+randomUUID(),kind,
        paths:mutationTargets,preflight,perform,
        recordReceipt:MUTATIONS.has(name)||RECEIPT_ONLY_MUTATIONS.has(name)});
      // Only confirmed native file mutations get scoped invalidation. Failed,
      // uncertain, broad and directory changes keep the global fallback.
      if(!out.isError&&SEMANTIC_INVALIDATING_MUTATIONS.has(name)){
        const meta=out.structuredContent;
        if(meta?.dryRun===true)semanticTargets=[];
        else if(name==='edit_files'&&Array.isArray(meta?.files)){
          const files=meta.files as {path?:unknown;changed?:unknown}[];
          if(files.length&&files.every(f=>typeof f?.path==='string'&&typeof f.changed==='boolean'))
            semanticTargets=[...new Set(files.filter(f=>f.changed).map(f=>f.path as string))];
        }else if(['write_file','edit_block','edit_code_ranges','replace_symbol'].includes(name)){
          const raw=name==='edit_block'?args.file_path:args.path;
          if(typeof raw==='string'){
            const resolved=await validatePath(raw).catch(()=>undefined);
            if(resolved)semanticTargets=[resolved];
          }
        }
      }
    }finally{
      if(atomicMutationPaths&&!semanticTargets)readOnlyCoalescer.invalidate();
      releaseBarrier?.();
      if(freshnessBarrier){if(semanticTargets)for(const target of semanticTargets)invalidateProjectAffinity(target);else invalidateProjectAffinity();}
      // Invalidate after a failed/uncertain write too. A partial mutation
      // might have changed a file even if no successful reply was returned.
      // Native multi-file editors own their locks, so their execution kind
      // is external_mutation even though they also modify filesystem source.
      // Never infer that a structural/uncertain edit was confined to one root.
      const scoped=semanticTargets&&semanticTargets.every(target=>
        !/(?:^|[\\/])(?:\.git|\.gitignore|\.ignore|\.rgignore|\.gitmodules|package\.json|pnpm-workspace\.yaml|tsconfig[^\\/]*\.json|jsconfig[^\\/]*\.json)(?:[\\/]|$)/i.test(target));
      if(kind==='filesystem_mutation'||SEMANTIC_INVALIDATING_MUTATIONS.has(name)){
        if(scoped){for(const target of semanticTargets!){projectIndex.invalidate(target);codeGraph.invalidate(target);}}
        else{projectIndex.invalidate();codeGraph.invalidate();}
      }
      if(SEMANTIC_INVALIDATING_MUTATIONS.has(name)){
        if(scoped)for(const target of semanticTargets!)invalidateSemanticProject(target);
        else invalidateSemanticProject();
      }
    }
    if(out.isError && !out.structuredContent?.error){out={...out,structuredContent:{...out.structuredContent,error:{code:'TOOL_FAILED',retryable:false,callId:parent.id}}};}

  }catch(err){out=failure(err,parent.id);}
  const kind=executionKindForTool(name);
  out=attachExecutionOutcome(out,name,parent.id,kind);
  if(projectAffinity){
    try{
      const outcome=classifyExecution(out,kind);
      let evidence;
      if(isTrackedMutation(name,args)&&out.structuredContent?.dryRun!==true&&(!out.isError||outcome==='uncertain'))
        evidence=await recordProjectMutation(projectAffinity,name,args,out.structuredContent as Record<string,unknown>|undefined);
      else if(!out.isError&&completedVerification(name,args,out.structuredContent)){
        evidence=await recordProjectVerification(projectAffinity,name,true);
        if(evidence.state==='current'&&evidence.evidenceId)await linkMutationChainVerification(projectAffinity,evidence.evidenceId);
      }
      let chain;
      if(kind!=='read'&&(out._meta as Record<string,unknown>|undefined)?.mutationReceipt)
        chain=await recordMutationChain({callRef:parent.id,tool:name,project:projectAffinity,targets:mutationTargets,result:out});
      out={...out,_meta:{...out._meta,verificationEvidence:evidence,
        ...(chain?{mutationChain:{id:chain.id,previousId:chain.previousId??null,
          rollbackSnapshotId:chain.rollbackSnapshotId??null,verificationEvidenceId:chain.verificationEvidenceId??null}}:{})}};
    }catch{/* Evidence/chain telemetry must never change the tool outcome. */}
  }
  // Only proven duplicate JSON text is shortened; independent file/search
  // output, images and full structured results remain byte-for-byte intact.
  out=compactDuplicatedToolText(out);
  trackExecutionOutcome(classifyExecution(out,kind));
  const durationMs=Math.round(performance.now()-start);
  const returnedError=out.structuredContent?.error as {code?:string;causeCode?:string}|undefined;
  const error=name==='code_mode'&&returnedError?.code==='CODE_MODE_SCRIPT_FAILED'&&returnedError.causeCode
    ?{...returnedError,code:returnedError.causeCode}:returnedError;
  const repeated=repeatFailureGuard.observe(name,args,!!out.isError,error?.code);
  if(repeated){
    // Advisory only: keep the original error and never execute a retry.
    const content='BRC REPEATED FAILURE ('+repeated.count+' identical failures): '+repeated.hint;
    const previous=out.structuredContent as Record<string,unknown>|undefined;
    const recovery=previous?.recovery as Record<string,unknown>|undefined;
    out={...out,content:[...out.content,{type:'text' as const,text:content}],
      structuredContent:{...previous,repeatedFailureCount:repeated.count,
        recovery:{...recovery,automaticRetry:false,suggestion:repeated.hint}}};
  }
   const phase=out.isError?'ERROR':out.structuredContent?.pending===true?'PENDING':'OK';
  recordToolPerformance(TOOL_HANDLERS.has(name)?name:'unknown',durationMs,out,phase);
  const managedId=out.structuredContent?.jobId;
  const note=phase==='PENDING'
    ? ('Job '+(typeof managedId==='string'?managedId:'pending')+' | running locally; not finished')
    : name==='run_command' ? summarizeCommandActivity(out).detail
    : name==='start_process' && phase==='OK' ? 'Process started; it may still be running'
    : phase==='ERROR' ? ((error?.code??'TOOL_FAILED')+': '+failureReason(name,error?.code??'TOOL_FAILED'))
    : summarizeToolOutcome(name,out);
  activity.tool(phase,name,parent.id,durationMs,error?.code,action,note,
    logMode==='mymcp'?mymcpResultPreview(name,out,args):
      logMode==='verbose'?traceToolResult(name,out):undefined);
  // Persist sanitized metadata and a <=4-KiB output preview without adding
  // another in-memory history ring. Never log the history query itself.
  if(name!=='get_recent_tool_calls')
    toolHistory.addCall(name,args,out,durationMs,{phase,callId:parent.id,
      action,errorCode:error?.code,note});
  if(out.isError){
    const code=error?.code??'TOOL_FAILED';
    // Preserve classified failures in the bounded diagnostic records.
    // The compact 3-line tool entry already contains this safe diagnosis.
    // Do not print a fourth generic failure line; the detailed result remains available.
    const meta=out.structuredContent as Record<string,unknown>|undefined;
    const cause=(meta?.recovery as Record<string,unknown>|undefined)?.cause;
    const exitCode=name==='run_command'&&code==='COMMAND_FAILED'&&typeof meta?.exitCode==='number'
      ?meta.exitCode:undefined;
    recordToolFailure({tool:name,code,durationMs,callId:parent.id,
      ...(exitCode!==undefined?{exitCode,diagnostic:
        typeof meta?.commandFailureKind==='string' &&
          /^(?:NONZERO_EXIT|GIT_NOT_REPOSITORY|PROJECT_MANIFEST_MISSING|TYPECHECK_ERROR|SYNTAX_ERROR|MODULE_RESOLUTION|EXECUTABLE_NOT_FOUND|SHELL_CHAIN_SYNTAX|DOCKER_DAEMON_UNAVAILABLE)$/.test(meta.commandFailureKind)
          ?meta.commandFailureKind:safeCommandDiagnostic(cause)}:{}),
      ...(name==='code_mode'&&code==='CODE_MODE_SCRIPT_FAILED'&&typeof meta?.scriptDiagnostic==='string'?{diagnostic:meta.scriptDiagnostic}:{})});
  }
  return {...out,_meta:{...out._meta,callId:parent.id,durationMs}};
  } finally {
    // Even unexpected logging/serialization failures must release idle tracking.
    markToolFinished();
  }
}

// Job steps run through the same dispatcher (validation, usage tracking, error wrapping).
setJobToolExecutor(async (name, args) => (await callTool(name, args)) as ServerResult);
setCodeModeToolExecutor(callTool,fullToolCatalog);
