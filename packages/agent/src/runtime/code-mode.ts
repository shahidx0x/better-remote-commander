/**
 * BRC-native Code Mode: one remote MCP invocation coordinates many LOCAL tool
 * calls. Model-supplied JavaScript executes in a bounded QuickJS/WASM worker,
 * never in Node's vm, eval, child_process, or the relay.
 *
 * Every guest tool call passes through the original dispatcher so filesystem
 * permissions, source preconditions, process policy, activity and receipts
 * still apply. No automatic replay of failed/uncertain writes is attempted.
 */
import { Worker } from 'node:worker_threads';
import {randomUUID} from 'node:crypto';
import { z } from 'zod';
import type { ToolResult } from 'brc-shared';
import type { ToolDefinition } from '../core/tool-definitions.js';
import { AgentError, failure } from './errors.js';
import { getCallContext, withCallContext } from '../context.js';
import {configManager} from '../core/config-manager.js';
import {
  beginDurableExecution,durablePrepareStep,durableSettleStep,finishDurableExecution,canBatchReadCheckpoint,
  durableNamedStepGet,durableNamedStepSave,
  executeWithSafeRetry,beforeToolCall,afterToolCall,searchSnippets,getSnippet,saveSnippet,
  autoSaveSuccessfulWorkflow,selectSavedWorkflow,specialistAllows,specialistRoles,harnessVNextStatus,
  type HarnessReply,
} from './harness-vnext.js';
import {semanticSearch} from './semantic-project-search.js';
import {
  openProjectSession,getProjectSession,updateProjectSession,listProjectSessions,observeProjectSessionBatch,
  putResultHandle,maybePutResultHandle,readResultHandle,dropResultHandle,WorkflowResultMemo,
  saveResourceAlias,getResourceAlias,listResourceAliases,forgetResourceAlias,
  createFiber,getFiber,updateFiber,listFibers,roundTripAcceleratorStatus,
} from './roundtrip-accelerator.js';
import {codeModeScheduler,type CodeModeLease} from './code-mode-scheduler.js';
import {inferProjectAffinity} from './project-affinity.js';
import {readOnlyCoalescer} from './read-only-coalescer.js';
import {validatePath} from '../core/tools/filesystem.js';
import {textFile,sensitive} from './workspace.js';
import {withSourceBufferScope} from './memory-admission.js';
import {circuitBreakers} from './circuit-breakers.js';
import {classifyHeavyCodeModeTask,heavyTaskPolicyStatus} from './heavy-task-policy.js';
import {systemPressureStatus} from './system-pressure.js';
import {runProjectPreflight,type ProjectPreflight} from './preflight-self-heal.js';
import {adaptiveTaskConcurrency} from './task-parallelism.js';
import {MAX_LIGHTWEIGHT_PARALLELISM} from './parallel-capacity.js';
import {compactModelState} from './model-state-compression.js';
import {SourceObservationLedger} from './stale-source-guard.js';
import {measureAsync,recordDuration} from './agent-performance.js';
import {checkpointRecoveryCapsule,latestRecoveryCapsule,type RecoveryStatus} from './recovery-capsule.js';
import {adaptiveToolBudget,projectAdaptiveToolResult,adaptiveFinalText,compactStructured,blockPageAdvance,safeUtf16End} from './adaptive-result-budget.js';
import {getVerificationEvidence,isTrackedMutation,completedVerification} from './verification-evidence.js';
import {SpecialistRoutingPolicy,specialistPolicyStatus} from './specialist-policy.js';
import {codeModeHelp} from './code-mode-help.js';
import {compactReadStepReport} from './context-reuse.js';
import {resultPresentationMode} from './result-presentation.js';

type Args = Record<string,unknown>;
type Executor = (name:string,args:Args)=>Promise<ToolResult>;
type RpcRequest = {type:'call'|'search'|'describe'|'semantic'|'snippet'|'agent'|'harness'|'trace'|'step'|'roundtrip'|'workflow'|'parallel';name?:unknown;args?:unknown;query?:unknown};
type RpcReply = {ok:boolean;value?:unknown;error?:{code:string;message:string}};
type Step = {tool:string;outcome:'ok'|'error'|'pending'|'uncertain';durationMs:number;errorCode?:string;jobId?:string;outputTruncated?:boolean;attempts?:number;replayed?:boolean;role?:string;specialty?:string;autoSpecialist?:boolean;coalesced?:boolean;parked?:boolean;projectKey?:string;autoEscalated?:boolean;escalationReason?:string};
type WorkerMessage =
  |{type:'rpc';id:number;request:RpcRequest}
  |{type:'done';value:unknown}
  |{type:'error';message:string;diagnostic?:{phase:'compile'|'runtime';name?:string;line?:number;column?:number}};

export const CodeModeArgsSchema=z.object({
  source:z.string().min(1).max(50_000).describe(
    'PARALLEL FIRST for suitable independent coding work: tools.parallelSafe for reads/searches/explicit run_command calls; omit max_concurrency for hardware/load-adapted lightweight fanout up to 6. Concurrent outer code_mode calls when supported. Await dependencies; serialize competing writes. Start with await tools.help(). Features: tools.help("features"). Ordinary calls/specialists stay sequential. QuickJS body ending with return; no Node/fs/fetch.'),
  max_runtime_ms:z.number().int().min(1000).max(105_000).optional().default(85_000).describe(
    'Total workflow deadline. For long builds use tools.call("spawn_job",...) and inspect the returned job ID in a later MCP call.'),
  report:z.enum(['compact','full']).optional().default('compact').describe('Compact summarizes repeated ordinary successful reads; full retains every step. Errors, writes and pending jobs remain visible.'),
  max_calls:z.number().int().min(1).max(96).optional().default(48).describe(
    'Maximum nested local tool invocations. Tool discovery does not count against this budget.'),
});

// The source program cannot manufacture an arbitrary Node capability.
// These methods reuse existing BRC tools; they do not widen the account's
// allowedDirectories or bypass normal command, file and plugin policies.
export const CODE_MODE_ALLOWED_TOOLS=new Set([
  'read_file','read_multiple_files','read_code_file','read_code_ranges','read_symbol','list_directory','get_file_info',
  'start_search','get_more_search_results','stop_search','list_searches',
  'project_context','project_map','context_pack','code_graph','lsp_query',
  'write_file','edit_block','edit_files','apply_patch','create_directory','move_file','delete_file',
  'run_command','discover_checks','run_project_checks',
  'worker_tasks','worker_patch','worker_integrate',
  'spawn_job','get_job','list_jobs','wait_jobs','cancel_job','run_parallel',
  'start_process','read_process_output','interact_with_process','list_sessions',
  'git_status','git_diff','git_log',
  'list_plugin_tools','call_plugin_tool','agent_status',
  'ast_search','find_symbols','find_references','write_pdf',
]);

const CODE_MODE_VIRTUAL_TOOLS:ToolDefinition[]=[
  {
    name:'code_mode_help',
    description:'Code Mode onboarding: parallelism examples, full feature/API map and error recovery. Prefer await tools.help(topic); no tool execution or state writes.',
    inputSchema:{type:'object',properties:{topic:{type:'string',maxLength:160,description:'Help topic, alias or available tool name. Unknown topics return the overview and supported topics.'}}},
    annotations:{readOnlyHint:true}
  },
  {
    name:'parallel_safe',
    description:'Run independent verified reads, get_job status/output reads, blocking start_search calls and explicit run_command calls through the normal bounded job scheduler. Commands retain command/path policy and CPU limits and may mutate; do not overlap competing writes. Omitted search wait defaults to true. Cursors, other job-control tools and direct file mutations remain separate.',
    inputSchema:{type:'object',required:['calls'],properties:{
      calls:{type:'array',minItems:1,maxItems:16,items:{type:'object',required:['tool','args'],properties:{
        tool:{type:'string'},args:{type:'object'},depends_on:{type:'array',items:{type:'integer',minimum:0}}
      }}},
      max_concurrency:{type:'integer',minimum:1,maximum:MAX_LIGHTWEIGHT_PARALLELISM,default:MAX_LIGHTWEIGHT_PARALLELISM},
      timeout_ms:{type:'integer',minimum:1000,maximum:100000},
      output_chars:{type:'integer',minimum:200,maximum:16000},preflight:{type:'boolean',description:'Check eligibility and dependencies without executing any tools.'}
    }},annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'semantic_project_search',
    description:'LOCAL pageable semantic/hybrid project discovery with a persistent 64 MiB oldest-first cache. Keep discovery inside Code Mode: use small pages/preview_chars, follow continuation.next, or query local result handles instead of switching to direct fallback because output is large.',
    inputSchema:{type:'object',required:['path','query'],properties:{
      path:{type:'string'},query:{type:'string'},limit:{type:'integer',minimum:1,maximum:30},
      offset:{type:'integer',minimum:0,maximum:6999},preview_chars:{type:'integer',minimum:80,maximum:1200},
      include_preview:{type:'boolean'},refresh:{type:'boolean'}
    }},annotations:{readOnlyHint:true}
  },
  {
    name:'saved_workflow_search',
    description:'Search successful/saved Code Mode workflow snippets stored locally inside the 30 MiB harness quota.',
    inputSchema:{type:'object',required:['query'],properties:{query:{type:'string'},limit:{type:'integer',minimum:1,maximum:25}}},
    annotations:{readOnlyHint:true}
  },
  {
    name:'saved_workflow_get',
    description:'Load one saved Code Mode workflow by id or name.',
    inputSchema:{type:'object',required:['id'],properties:{id:{type:'string'}}},annotations:{readOnlyHint:true}
  },
  {
    name:'saved_workflow_save',
    description:'Save or update a reusable Code Mode workflow locally. Storage is bounded and oldest records are evicted.',
    inputSchema:{type:'object',required:['name','source'],properties:{
      name:{type:'string'},description:{type:'string'},source:{type:'string'},
      tags:{type:'array',items:{type:'string'}},tools:{type:'array',items:{type:'string'}}
    }},annotations:{readOnlyHint:false,destructiveHint:false}
  },
  {
    name:'specialist_agent',
    description:'MANDATORY for explicit independent workstreams in complex/multi-domain work. Run a bounded local specialist role (explorer/reviewer/tester/coder) over 1-16 BRC steps, optionally labeled with a technical specialty such as go/nestjs/flutter. The agent also auto-routes eligible calls when the AI omits delegation. No second LLM is spawned.',
    inputSchema:{type:'object',required:['role','task','steps'],properties:{
      role:{type:'string',enum:['explorer','reviewer','tester','coder']},specialty:{type:'string',maxLength:64},task:{type:'string'},
      steps:{type:'array',minItems:1,maxItems:16,items:{type:'object',required:['tool','args'],properties:{tool:{type:'string'},args:{type:'object'}}}},
      continue_on_error:{type:'boolean'}
    }},annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'project_session',
    description:'Open/get/update/list a persistent local project session so later Code Mode runs can reuse project state, recent paths, job IDs and terminal session IDs without rediscovery.',
    inputSchema:{type:'object',required:['op'],properties:{
      op:{type:'string',enum:['open','get','update','list']},id:{type:'string'},name:{type:'string'},
      root:{type:'string'},state:{type:'object'},patch:{type:'object'},limit:{type:'integer',minimum:1,maximum:64}
    }},annotations:{readOnlyHint:false,destructiveHint:false}
  },
  {
    name:'durable_step',
    description:'Named durable checkpoint helper. Preferred form inside Code Mode is await tools.step("name", async()=>{...}); completed values replay locally after interruption.',
    inputSchema:{type:'object',required:['name'],properties:{name:{type:'string'}}},annotations:{readOnlyHint:false,destructiveHint:false}
  },
  {
    name:'result_handle',
    description:'Store/read/search/drop large intermediate results locally instead of returning them through the calling AI. Automatic large nested tool responses also include a local resultHandle.',
    inputSchema:{type:'object',required:['op'],properties:{
      op:{type:'string',enum:['store','get','drop']},id:{type:'string'},value:{},label:{type:'string'},
      query:{type:'string',maxLength:512},offset:{type:'integer',minimum:0},length:{type:'integer',minimum:200,maximum:32768},
      limit:{type:'integer',minimum:1,maximum:20},contextBefore:{type:'integer',minimum:0,maximum:4096},contextAfter:{type:'integer',minimum:0,maximum:4096},caseSensitive:{type:'boolean'},peek:{type:'boolean'}
    }},annotations:{readOnlyHint:false,destructiveHint:false}
  },
  {
    name:'reusable_terminal',
    description:'Start or reuse a named terminal session, then read/send/forget it by alias. Reuses existing stable BRC terminal session IDs instead of repeatedly launching processes.',
    inputSchema:{type:'object',required:['op','name'],properties:{
      op:{type:'string',enum:['start','get','read','send','list','forget']},name:{type:'string'},
      startArgs:{type:'object'},input:{type:'string'},cursor:{type:'integer',minimum:0},length:{type:'integer',minimum:1,maximum:2000}
    }},annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'reusable_browser',
    description:'Bind/reuse one named browser plugin session and call Playwright/plugin tools through the existing plugin connection. Does not start a second browser or change relay tools.',
    inputSchema:{type:'object',required:['op','name'],properties:{
      op:{type:'string',enum:['bind','get','call','list','forget']},name:{type:'string'},plugin:{type:'string'},
      tool:{type:'string'},args:{type:'object'},metadata:{type:'object'}
    }},annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'saved_workflow_run',
    description:'Automatically match and execute one unambiguous saved successful Code Mode workflow locally. Use tools.call("saved_workflow_run",{query,context}) or tools.workflows.run(query,context).',
    inputSchema:{type:'object',required:['query'],properties:{query:{type:'string'},context:{type:'object'}}},
    annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'durable_fiber',
    description:'Create/start/status/wait/resume/list a named long-running durable fiber backed by existing persistent BRC background jobs. Safe interrupted read-only tails can resume; uncertain mutations are not replayed.',
    inputSchema:{type:'object',required:['op'],properties:{
      op:{type:'string',enum:['create','start','status','wait','resume','list']},name:{type:'string'},
      steps:{type:'array',minItems:1,maxItems:50,items:{type:'object'}},continue_on_error:{type:'boolean'},
      timeout_ms:{type:'integer',minimum:1000,maximum:21600000},wait_ms:{type:'integer',minimum:0,maximum:100000}
    }},annotations:{readOnlyHint:false,destructiveHint:true}
  },
  {
    name:'roundtrip_status',
    description:'Inspect persistent project sessions, local result handles, reusable aliases and durable fibers sharing the 30 MiB harness quota.',
    inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}
  },
  {
    name:'harness_status',
    description:'Inspect durable Code Mode, retry, snippet, trace and local storage quota health.',
    inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}
  },
  {
    name:'workflow_trace',
    description:'Return the current bounded workflow trace summary for this Code Mode execution.',
    inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}
  },
];

const PARALLEL_SAFE_STATEFUL_DENY=new Set([
  'get_more_search_results','stop_search','list_searches',
  'spawn_job','list_jobs','wait_jobs','cancel_job','run_parallel','read_process_output','list_sessions','agent_status',
]);
const MAX_TOOL_TEXT=36_000;
const MAX_TOOL_RESPONSE=65_000;
const MAX_FINAL_RESPONSE=48_000;
const MAX_FILE_SCRIPT_BYTES=256*1024;
/** Strip only a complete single JavaScript Markdown fence. No speculative
 * syntax fixes, command translation or execution of prose. */
export function normalizeCodeModeSource(source:string){
 const m=/^\s*```(?:javascript|js)\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(source);
 return m&&!/^\s*```/m.test(m[1])?m[1]:source;
}
const MAX_TOOL_DISCOVERY=24;
const MAX_SOURCE_OUTPUT=18_000;

function blocked(code:string,message:string,steps:Step[]=[]):ToolResult {
  const error=new AgentError(code,message,false);
  const base=failure(error);
  return {...base,structuredContent:{...base.structuredContent,
    codeMode:{completedSteps:steps,completedCalls:steps.length,partial:steps.length>0,
      automaticRetry:false}}};
}
function limited(value:unknown,size:number):string {
  let result='';
  try{result=JSON.stringify(value)??'null';}catch{return '[not JSON serializable]';}
  return result.length>size?result.slice(0,size):result;
}
/** Small, bounded schema-to-TypeScript hint similar to Cloudflare's
 * focused method declarations. JSON Schema remains the authority.
 */
function schemaAsTs(raw:unknown,depth=0):string{
  if(depth>5||!raw||typeof raw!=='object')return 'unknown';
  const s=raw as Record<string,unknown>;
  if(Array.isArray(s.enum)&&s.enum.length>0&&s.enum.length<=24)
    return s.enum.map(v=>JSON.stringify(v)).join(' | ');
  const variants=(s.anyOf??s.oneOf) as unknown[]|undefined;
  if(Array.isArray(variants)&&variants.length>0&&variants.length<=12)
    return variants.map(x=>schemaAsTs(x,depth+1)).join(' | ');
  if(Array.isArray(s.allOf)&&s.allOf.length>0&&s.allOf.length<=8)
    return (s.allOf as unknown[]).map(x=>schemaAsTs(x,depth+1)).join(' & ');
  if(s.type==='array')return '('+schemaAsTs(s.items,depth+1)+')[]';
  if(s.type==='object'||(s.properties&&typeof s.properties==='object')){
    const props=s.properties as Record<string,unknown>|undefined;
    const required=new Set(Array.isArray(s.required)?s.required:[]);
    const members=Object.entries(props??{}).slice(0,80).map(([name,child])=>
      JSON.stringify(name)+(required.has(name)?': ':'?: ')+schemaAsTs(child,depth+1)+';');
    if(s.additionalProperties===true)members.push('[key: string]: unknown;');
    return '{ '+members.join(' ')+' }';
  }
  if(s.type==='string'||s.type==='number'||s.type==='boolean'||s.type==='null')return s.type;
  if(s.type==='integer')return 'number';
  return 'unknown';
}
function parallelEligibility(def:ToolDefinition|undefined,name:string){
  const eligible=!!def&&CODE_MODE_ALLOWED_TOOLS.has(name)&&!PARALLEL_SAFE_STATEFUL_DENY.has(name)&&(def.annotations?.readOnlyHint===true||name==='run_command');
  return {eligible,mode:eligible?(name==='start_search'?'blocking_search':name==='run_command'?'explicit_command':'read'):'sequential_only',...(name==='start_search'?{requires:{wait:true}}:{})};
}
function scriptDiagnostic(message:string){
  if(/cannot read property|of undefined|of null|undefined is not an object/i.test(message))
    return {kind:'GUEST_MISSING_FIELD',suggestion:'A script accessed a missing field. Inspect the returned structuredContent, isError, outputTruncated and resultUnavailable before accessing nested fields. Use tools.describe(name) and narrow/read the exact missing result; do not rerun completed mutations.'};
  if(/not a function|not iterable|not an object/i.test(message))
    return {kind:'GUEST_WRONG_TYPE',suggestion:'The script used the wrong value shape. parallelSafe returns an envelope with results, not a raw array. Inspect exact tool reply fields and use Array.isArray before iterating.'};
  if(/not defined|uninitialized variable/i.test(message))
    return {kind:'GUEST_UNKNOWN_NAME',suggestion:'Check variable declarations and tool names. The guest has only the documented tools API and standard JavaScript, not Node.js or host globals.'};
  if(/unexpected token|expecting |syntax error|unterminated|invalid assignment/i.test(message))
    return {kind:'GUEST_SYNTAX',suggestion:'Correct the JavaScript syntax and quoting before submitting another workflow. Verify any earlier mutations before retrying.'};
  return {kind:'GUEST_OTHER',suggestion:'Inspect the returned guest error and completed tool steps, then correct the script. Use tools.describe and tools.help("errors"); do not replay completed or uncertain mutations.'};
}
const descriptionCache=new WeakMap<ToolDefinition,Record<string,unknown>>();
const searchMetadataCache=new WeakMap<ToolDefinition,{name:string;desc:string}>();
function describe(def:ToolDefinition):Record<string,unknown>{
  const cached=descriptionCache.get(def);if(cached)return cached;
  const signature='declare const tools: { call(name: '+JSON.stringify(def.name)+
    ', args: '+schemaAsTs(def.inputSchema)+'): Promise<ToolResult> };';
  const value={name:def.name,description:def.description.slice(0,5000),
    inputSchema:def.inputSchema,types:signature.slice(0,6000),parallelSafe:parallelEligibility(def,def.name)};
  descriptionCache.set(def,value);return value;
}
function search(catalog:ToolDefinition[],query:string):unknown {
  const terms=query.toLowerCase().trim().split(/[^a-z0-9_]+/).filter(x=>x.length>1).slice(0,12);
  if(!terms.length)return [];
  const hits=catalog.map(def=>{
    let metadata=searchMetadataCache.get(def);
    if(!metadata){metadata={name:def.name.toLowerCase(),desc:def.description.toLowerCase().slice(0,1300)};searchMetadataCache.set(def,metadata);}
    const {name,desc}=metadata;
    const score=terms.reduce((sum,term)=>sum+
      (name===term?12:name.includes(term)?6:0)+(desc.includes(term)?1:0),0);
    return {def,score};
  }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.def.name.localeCompare(b.def.name));
  return hits.slice(0,12).map(x=>({name:x.def.name,description:x.def.description.slice(0,180),parallelSafe:parallelEligibility(x.def,x.def.name).eligible}));
}
async function toolReply(result:ToolResult,label:string,memo?:WorkflowResultMemo):Promise<{value:Record<string,unknown>;truncated:boolean;handle?:{id:string;label:string;bytes:number;originalBytes:number;partial:boolean;local:boolean;storageQuotaBytes:number}}>{
  const content=Array.isArray(result.content)?result.content:[];
  const textContent=content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
  const mediaOmitted=content.some(c=>c.type!=='text');
  const fullValue:Record<string,unknown>={
    text:textContent,isError:!!result.isError,pending:result.structuredContent?.pending===true,mediaOmitted,
    ...(result.structuredContent?{structuredContent:result.structuredContent}:{})
  };
  const budget=adaptiveToolBudget(label,result);
  // Complete compact source pages need no duplicate saved-result round trip.
  // Explicit large reads still retain their omitted content behind a handle.
  const compactRead=label==='read_code_file'&&typeof result.structuredContent?.text==='string'
    ?result.structuredContent.text.length<=12_000
    :['read_file','read_multiple_files'].includes(label)&&textContent.length<=budget.textBudget;
  const fullMetadataFits=limited(result.structuredContent,32_001).length<=32_000;
  const handle=compactRead&&fullMetadataFits?null:
    await maybePutResultHandle(fullValue,label,budget.handleThreshold,memo).catch(()=>null);
  const projected=projectAdaptiveToolResult(label,result,textContent,!!handle);
  let value:Record<string,unknown>={
    text:projected.text.slice(0,MAX_TOOL_TEXT),
    isError:!!result.isError,pending:result.structuredContent?.pending===true,mediaOmitted,
    ...(projected.structuredContent?{structuredContent:projected.structuredContent}:{}),
    resultBudget:{textChars:budget.textBudget,handleThreshold:budget.handleThreshold,adaptive:true},
    ...(handle?{resultHandle:handle,continuation:{required:true,stayInCodeMode:true,
      next:{method:'tools.results.get',args:[handle.id,{offset:0,length:12000}]},
      note:'This is a compact preview. Retrieve omitted local content before deriving edits; source next offsets describe the source page.'}}:{})
  };
  let truncated=!(compactRead&&fullMetadataFits)&&
    (!!handle||textContent.length>budget.textBudget||textContent.length>MAX_TOOL_TEXT);
  if(truncated)value.outputTruncated=true;
  if(limited(value,MAX_TOOL_RESPONSE).length>=MAX_TOOL_RESPONSE){
    const clippedMeta=compactStructured(projected.structuredContent,label);
    const pageUnsafe=/^(?:read_file|read_multiple_files|read_code_ranges|read_code_context)$/.test(label);
    value={text:projected.text.slice(0,safeUtf16End(projected.text,Math.min(MAX_SOURCE_OUTPUT,projected.text.length))),
      isError:!!result.isError,pending:result.structuredContent?.pending===true,
      ...(clippedMeta?{structuredContent:pageUnsafe?blockPageAdvance(clippedMeta):clippedMeta}:{}),
      outputTruncated:true,mediaOmitted,resultBudget:{textChars:MAX_SOURCE_OUTPUT,adaptive:true},
      ...(handle?{resultHandle:handle}:{}),
      note:handle
        ?'The full bounded/redacted result is retained locally. Stay inside Code Mode: use tools.results.search(resultHandle.id, query) or tools.results.get(resultHandle.id,{offset,length}) for omitted detail. Do not switch to direct fallback solely because this result is large.'
        :'The result exceeded the Code Mode limit. Stay inside Code Mode and request a smaller range/page.'};
    truncated=true;
  }
  return {value,truncated,...(handle?{handle}:{} )};
}

export async function executeCodeMode(
  input:z.infer<typeof CodeModeArgsSchema>,catalog:ToolDefinition[],
  executor:Executor,outerSignal?:AbortSignal,
):Promise<ToolResult>{
  if(outerSignal?.aborted)return blocked('CODE_MODE_CANCELLED','The caller cancelled the workflow before it started.');
  const accessParent=getCallContext();
  if(accessParent?.resultAccessStamp===undefined){
    await configManager.init();
    return withCallContext({...accessParent??{id:randomUUID(),remote:false,client:null},resultAccessStamp:configManager.resultAccessStamp()},()=>executeCodeMode(input,catalog,executor,outerSignal));
  }
  input={...input,source:normalizeCodeModeSource(input.source)};
  const parent=getCallContext();
  const workflowId=randomUUID();
  let schedulerLease:CodeModeLease;
  try{schedulerLease=await codeModeScheduler.acquire(workflowId,outerSignal);}
  catch(error){
    const e=error instanceof AgentError?error:new AgentError('CODE_MODE_ADMISSION_FAILED',
      error instanceof Error?error.message:'Code Mode admission failed.',true);
    const base=failure(e);
    return {...base,structuredContent:{...base.structuredContent,
      codeMode:{workflowId,completedSteps:[],completedCalls:0,partial:false,
        automaticRetry:false,scheduler:codeModeScheduler.status()}}};
  }
  const steps:Step[]=[];
  const specialistPolicy=new SpecialistRoutingPolicy(input.source);
  const pendingJobs:string[]=[];
  const controller=new AbortController();
  let activeTool=false;
  let closed=false;
  let calls=0;
  let discoveries=0;
  let scriptLoads=0;
  let parallelBatchCount=0;
  let lastParallelPlan:{capacity:number;submitted:number;requested:number;batchLimit:number;pressure:string}|undefined;
  const parallelFeedback=()=>lastParallelPlan?{
    ...lastParallelPlan,batches:parallelBatchCount,
    ...(lastParallelPlan.batchLimit<lastParallelPlan.capacity?{guidance:
      'Capacity '+lastParallelPlan.capacity+'; this request supplied '+lastParallelPlan.submitted+
      ' calls with max_concurrency '+lastParallelPlan.requested+'. If more independent work is known, submit up to '+
      lastParallelPlan.capacity+' together and omit max_concurrency. Do not duplicate work to fill slots.'}:{}),
  }:undefined;
  // Only parent-issued bridge errors may supply a diagnostic cause code.
  // Bounded and workflow-local; guest-authored error.code is never trusted.
  const bridgeFailures=new Map<string,string>();
  let activeProjectSessionId:string|undefined;
  const projectObservations:Array<{tool:string;args:Args;meta:Record<string,unknown>}>=[];
  const touchedPaths=new Set<string>();
  const preflightResults=new Map<string,ProjectPreflight>();
  const projectKeys=new Set<string>();
  const verificationResults=new Map<string,Awaited<ReturnType<typeof getVerificationEvidence>>>();
  const rollbackSnapshotIds=new Set<string>();
  const sourceLedger=new SourceObservationLedger();
  const checkedRecoveryProjects=new Set<string>();
  let bufferedRecoveryReads=0;
  let recoveryHint:Awaited<ReturnType<typeof latestRecoveryCapsule>>=null;
  let recoveryDelivered=false;
  const continuationHandles=new Map<string,{id:string;label:string;bytes:number;originalBytes:number;partial:boolean;local:boolean;storageQuotaBytes:number}>();
  const consumedContinuationHandles=new Set<string>();
  const resultMemo=new WorkflowResultMemo();
  let truncatedWithoutHandle=0;
  const semanticContinuations=new Map<string,Record<string,unknown>>();
  const catalogView=catalog.filter(t=>CODE_MODE_ALLOWED_TOOLS.has(t.name));
  const discoveryCatalog=[...catalogView,...CODE_MODE_VIRTUAL_TOOLS];
  const names=new Map(catalogView.map(t=>[t.name,t]));
  const discoverableNames=new Map(discoveryCatalog.map(t=>[t.name,t]));
  const started=Date.now();

  let durability:Awaited<ReturnType<typeof beginDurableExecution>>;
  try{durability=await measureAsync('durableLookup',()=>beginDurableExecution(input.source,parent?.id??workflowId));}
  catch(error){
    schedulerLease.release();
    return blocked('CODE_MODE_DURABILITY_UNAVAILABLE',
      'Durable Code Mode storage could not initialize: '+(error instanceof Error?error.message.slice(0,400):'unknown local storage error'));
  }
  const {execution,trace,resumed}=durability;

  const rememberPaths=(args:Args)=>{
    for(const key of ['path','file_path','root','cwd','source','destination','outputPath']){
      const value=args[key];if(typeof value==='string')touchedPaths.add(value.slice(0,700));
    }
    if(Array.isArray(args.paths))for(const value of args.paths)
      if(typeof value==='string')touchedPaths.add(value.slice(0,700));
  };
  const ensurePreflight=async(project:string,intent:'read'|'mutation'|'heavy',tool:string)=>{
    const preflight=await runProjectPreflight(project,intent);
    preflightResults.set(project,preflight);
    await trace.event('project_preflight',{tool,detail:{project,intent,ok:preflight.ok,
      warnings:preflight.warnings.slice(0,4),healed:preflight.healed.slice(0,4)}});
    if(intent==='mutation'&&!preflight.safeToMutate)
      throw new AgentError('PREFLIGHT_BLOCKED','Project mutation preflight failed: '+preflight.warnings.join(' ').slice(0,500),true);
    if(intent==='heavy'&&!preflight.safeForHeavy)
      throw new AgentError('PREFLIGHT_BLOCKED','Heavy-task preflight failed: '+preflight.warnings.join(' ').slice(0,500),true);
    return preflight;
  };
  const verificationSummary=()=>[...verificationResults.values()].map(v=>({
    project:v.project,state:v.state,...('evidenceId' in v&&v.evidenceId?{evidenceId:v.evidenceId}:{}),
    ...('verifiedAt' in v&&v.verifiedAt?{verifiedAt:v.verifiedAt}:{}),
    ...('changedSinceVerification' in v&&v.hashCheck!=='deferred-stale'?{changedSinceVerification:v.changedSinceVerification}:{}),
    ...('hashCheck' in v?{hashCheck:v.hashCheck}:{}),
  }));
  const checkpointRecovery=async(status:RecoveryStatus,activeMutation?:{index:number;tool:string;code?:string})=>{
    const lastSafe=[...steps].reverse().find(s=>s.outcome==='ok'||s.outcome==='pending');
    const uncertain=activeMutation??(()=>{
      const step=[...steps].reverse().find(s=>s.outcome==='uncertain');
      return step?{index:steps.lastIndexOf(step),tool:step.tool,code:step.errorCode}:undefined;
    })();
    return measureAsync('recoveryCheckpoint',()=>checkpointRecoveryCapsule({
      id:execution.id,workflowId,executionId:execution.id,status,
      projects:[...projectKeys],touchedPaths:[...touchedPaths],pendingJobs,
      ...(lastSafe?{lastSafeStep:{index:steps.lastIndexOf(lastSafe),tool:lastSafe.tool,outcome:lastSafe.outcome}}:{}),
      ...(uncertain?{uncertainMutation:uncertain}:{}),
      rollbackSnapshotIds:[...rollbackSnapshotIds],verification:verificationSummary(),
    }));
  };
  const modelState=(status:string,outputTruncated=false)=>compactModelState({
    workflowId,status,steps,pendingJobs,retries:trace.record.retries,
    replayedSteps:trace.record.replayedSteps,touchedPaths:[...touchedPaths],
    preflights:[...preflightResults.values()],verification:verificationSummary(),
    specialist:specialistPolicy.summary(),
    recovery:recoveryHint,sourceObservations:sourceLedger.snapshot(),outputTruncated,
  });
  const continuationState=(finalHandle?:{id:string;label:string;bytes:number;originalBytes:number;partial:boolean;local:boolean;storageQuotaBytes:number})=>{
    if(finalHandle)continuationHandles.set(finalHandle.id,finalHandle);
    const handles=[...continuationHandles.values()].filter(h=>!consumedContinuationHandles.has(h.id)).slice(0,12);
    const truncatedSteps=steps.filter(s=>s.outputTruncated).map((s,index)=>({index,tool:s.tool}));
    const semantic=[...semanticContinuations.values()].slice(-8);
    const required=handles.length>0||truncatedWithoutHandle>0;
    if(!required&&!semantic.length)return null;
    return {
      required,stayInCodeMode:true,directFallbackRecommended:false,
      reason:required?'large_or_truncated_local_result':'semantic_pages_available',
      resultHandles:handles,truncatedSteps,semanticPages:semantic,
      nextActions:[
        'Use tools.results.search(handleId, query) to filter large local results.',
        'Use tools.results.get(handleId,{offset,length}) to page local results.',
        'For semantic discovery, narrow the query or follow continuation.next with offset/limit/preview_chars.',
        'Return only the compact evidence needed by the calling AI; do not switch to direct read/edit/test tools solely because a Code Mode result was large.'
      ],
    };
  };
  await checkpointRecovery('running').catch(()=>undefined);

  const runToolCall=async(name:string,args:Args,role?:string,specialty?:string,
    parallelResult?: (index:number,result:ToolResult)=>void):Promise<RpcReply>=>{
    if(!names.has(name))
      return {ok:false,error:{code:'CODE_MODE_TOOL_DENIED',message:'Tool not permitted in Code Mode. Use tools.search for available tools.'}};
    if(++calls>input.max_calls)
      return {ok:false,error:{code:'CODE_MODE_CALL_LIMIT',message:'Nested tool call budget exhausted.'}};
    if(activeTool)
      return {ok:false,error:{code:'CODE_MODE_NESTED_PARALLEL_DENIED',
        message:'This Code Mode workflow already has a nested tool call in flight. Use tools.parallelSafe for independent safe reads, run_parallel for independent commands, or separate concurrent code_mode workflows. See tools.help("parallelism").'}};
    const def=names.get(name)!;
    const readOnly=def.annotations?.readOnlyHint===true;
    let effectiveRole=role;
    let effectiveSpecialty=specialty;
    let autoSpecialist=false;
    if(role){
      specialistPolicy.observe(name,args);
    }else{
      const routed=specialistPolicy.autoRoute(name,args,readOnly,
        candidate=>specialistAllows(candidate,name,readOnly));
      if(routed){
        effectiveRole=routed.role;effectiveSpecialty=routed.specialty;autoSpecialist=true;
        await trace.event('specialist_auto_route',{tool:name,detail:{role:routed.role,
          specialty:routed.specialty,reason:routed.reason,domains:specialistPolicy.domains()}});
      }
    }
    if(effectiveRole&&!specialistAllows(effectiveRole,name,readOnly))
      return {ok:false,error:{code:'SPECIALIST_TOOL_DENIED',message:'Tool '+name+' is not permitted for specialist role '+effectiveRole+'.'}};
    if(name==='spawn_job'||name==='run_parallel'){
      const nested=name==='spawn_job'?args.steps:args.calls;
      if(Array.isArray(nested))for(const step of nested){
        if(!step||typeof step!=='object'||Array.isArray(step))continue;
        const tool=(step as Record<string,unknown>).tool;
        if(tool!==undefined&&(!CODE_MODE_ALLOWED_TOOLS.has(String(tool))||
          tool==='spawn_job'||tool==='run_parallel'))
          return {ok:false,error:{code:'CODE_MODE_NESTED_TOOL_DENIED',
            message:'Nested job/parallel tool is not available in Code Mode.'}};
      }
    }
    if(limited(args,512*1024).length>=512*1024)
      return {ok:false,error:{code:'CODE_MODE_INPUT_LIMIT',message:'Nested tool arguments exceed 512 KiB.'}};

    const prepared=await durablePrepareStep(execution,name,args,readOnly,trace);
    if(prepared.mustStop)return prepared.mustStop;
    if(prepared.replay){
      const reply=prepared.replay as RpcReply;
      const replayMeta=(reply.value as {structuredContent?:Record<string,unknown>}|undefined)?.structuredContent;
      const replayError=reply.ok
        ?name==='run_parallel'&&typeof replayMeta?.failed==='number'&&replayMeta.failed>0?'PARALLEL_CALL_FAILED':undefined
        :reply.error?.code;
      steps.push({tool:name,outcome:replayError?'error':'ok',durationMs:0,
        ...(replayError?{errorCode:replayError}:{}),replayed:true,attempts:0,
        ...(effectiveRole?{role:effectiveRole}:{}),...(effectiveSpecialty?{specialty:effectiveSpecialty}:{}),
        ...(autoSpecialist?{autoSpecialist:true}:{})});
      return reply;
    }

    const lifecycle=await beforeToolCall({
      executionId:execution.id,traceId:trace.record.id,tool:name,args,readOnly,
      step:prepared.index,
    },trace);
    const stepStart=Date.now();
    activeTool=true;
    let attempts=0;
    let coalesced=false;
    let parked=false;
    let projectKey:string|undefined;
    let autoEscalated=false;
    let escalationReason:string|undefined;
    try{
      rememberPaths(lifecycle.args);
      projectKey=await inferProjectAffinity(lifecycle.args).catch(()=>undefined);
      const escalation=classifyHeavyCodeModeTask(name,lifecycle.args,workflowId);
      if(projectKey){
        projectKeys.add(projectKey);
        if(!recoveryHint&&!checkedRecoveryProjects.has(projectKey)){
          checkedRecoveryProjects.add(projectKey);
          recoveryHint=await latestRecoveryCapsule(projectKey,execution.id).catch(()=>null);
        }
        if(!verificationResults.has(projectKey))
          verificationResults.set(projectKey,await getVerificationEvidence(projectKey));
        await schedulerLease.setProject(projectKey,controller.signal);
        await ensurePreflight(projectKey,escalation?'heavy':readOnly?'read':'mutation',name);
        if(!canBatchReadCheckpoint(name,readOnly))await checkpointRecovery('running').catch(()=>undefined);
      }
      if(!readOnly){
        await sourceLedger.guardMutation(name,lifecycle.args);
        await checkpointRecovery('running',{index:prepared.index,tool:name}).catch(()=>undefined);
      }
      autoEscalated=!!escalation;
      escalationReason=escalation?.reason;
      if(escalation)await trace.event('heavy_task_escalated',{tool:name,
        detail:{reason:escalation.reason,label:escalation.label,projectKey}});
      const effectiveName=escalation?'spawn_job':name;
      const effectiveArgs=escalation?escalation.spawnArgs:lifecycle.args;
      const rawInvoke=(signal:AbortSignal)=>parent||parallelResult
        ?withCallContext({...parent,client:parent?.client??null,remote:parent?.remote??false,
          id:execution.id+':'+prepared.index,signal,parallelResult,
          depth:(parent?.depth??0)+1,
          specialist:effectiveRole?{
            role:effectiveRole,
            ...(effectiveSpecialty?{specialty:effectiveSpecialty}:{}),
            routing:autoSpecialist?'AUTO':'EXPLICIT',
          }:undefined},()=>executor(effectiveName,effectiveArgs))
        :executor(effectiveName,effectiveArgs);

      const executeCore=async(sharedSignal:AbortSignal)=>{
        const permit=circuitBreakers.before(name,lifecycle.args);
        try{
          const executed=await executeWithSafeRetry(name,readOnly,()=>measureAsync('nativeToolExecution',()=>rawInvoke(sharedSignal)),trace);
          const response=executed.result;
          const meta=(response.structuredContent??{}) as Record<string,unknown>;
          const errorMeta=meta.error as {code?:unknown;message?:unknown}|undefined;
          const failureCode=typeof errorMeta?.code==='string'?errorMeta.code:undefined;
          const failureMessage=typeof errorMeta?.message==='string'?errorMeta.message:
            (Array.isArray(response.content)?response.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').slice(0,700):undefined);
          if(response.isError)circuitBreakers.failure(permit,failureCode,failureMessage);
          else circuitBreakers.success(permit);
          return executed;
        }catch(error){
          circuitBreakers.failure(permit,
            typeof (error as {code?:unknown})?.code==='string'?String((error as {code?:unknown}).code):undefined,
            error instanceof Error?error.message:undefined);
          throw error;
        }
      };
      const executeMaybeCoalesced=async()=>{
        if(readOnlyCoalescer.eligible(name,readOnly)){
          // Only the exact native source reader has an independently verified
          // scope. Other tools may inspect broader or multiple paths.
          const original=name==='read_code_file'&&typeof lifecycle.args.path==='string'?lifecycle.args.path:undefined;
          const scope=original?await validatePath(original).catch(()=>undefined):undefined;
          if(original&&!scope)return executeCore(controller.signal);
          const joined=await readOnlyCoalescer.run(name,lifecycle.args,controller.signal,executeCore,'workflow',scope);
          if(original&&scope){
            const current=await validatePath(original),same=process.platform==='win32'?current.toLowerCase()===scope.toLowerCase():current===scope;
            if(!same)throw new AgentError('FILE_CHANGED','Source path changed during shared read. Read again.');
            controller.signal.throwIfAborted();
          }
          coalesced=joined.coalesced;
          if(coalesced)await trace.event('read_coalesced',{tool:name,detail:{projectKey}});
          return joined.value;
        }
        return executeCore(controller.signal);
      };
      const timeout=typeof lifecycle.args.timeout_ms==='number'?lifecycle.args.timeout_ms:0;
      parked=name==='wait_jobs'||name==='run_parallel'||(name==='read_process_output'&&timeout>=250);
      const executed=parked
        ?await schedulerLease.parkWhile('waiting:'+name,executeMaybeCoalesced,controller.signal)
        :await executeMaybeCoalesced();

      attempts=executed.attempts;
      const response:ToolResult=autoEscalated
        ?{...executed.result,structuredContent:{...(executed.result.structuredContent??{}),
          autoEscalated:true,originalTool:name,escalationReason}}
        :executed.result;
      await afterToolCall({
        executionId:execution.id,traceId:trace.record.id,tool:name,args:lifecycle.args,
        readOnly,step:prepared.index,
      },response,Date.now()-stepStart,attempts,trace);
      const meta=(response.structuredContent??{}) as Record<string,unknown>;
      if(!response.isError){
        if(readOnly)await sourceLedger.recordRead(name,lifecycle.args,response);
        else await sourceLedger.refreshMutation(name,lifecycle.args);
        const rollbackId=meta.rollbackSnapshotId;
        if(typeof rollbackId==='string')rollbackSnapshotIds.add(rollbackId);
        if(projectKey&&((isTrackedMutation(name,lifecycle.args)&&meta.dryRun!==true)||completedVerification(name,lifecycle.args,meta))){
          // Use the native dispatcher's just-captured evidence for this same
          // operation, not a persistent cache. Explicit later evidence reads
          // always validate current file hashes again.
          const evidence=(response._meta as Record<string,unknown>|undefined)?.verificationEvidence as Awaited<ReturnType<typeof getVerificationEvidence>>|undefined;
          const sameProject=evidence?.project&&(process.platform==='win32'?evidence.project.toLowerCase()===projectKey.toLowerCase():evidence.project===projectKey);
          if(sameProject&&evidence&&(evidence.state==='unverified'||('hashCheck' in evidence&&
              (evidence.hashCheck==='captured'||evidence.hashCheck==='deferred-stale'))))
            verificationResults.set(projectKey,evidence);
          else verificationResults.set(projectKey,await getVerificationEvidence(projectKey));
        }
      }
      const pending=meta.pending===true;
      const error=meta.error as {code?:unknown;message?:unknown}|undefined;
      const nestedFailed=name==='run_parallel'&&typeof meta.failed==='number'&&meta.failed>0;
      const code=typeof error?.code==='string'?error.code:nestedFailed?'PARALLEL_CALL_FAILED':'TOOL_FAILED';
      const jobId=typeof meta.jobId==='string'?meta.jobId:undefined;
      const status=response.isError||nestedFailed?'error':pending?'pending':'ok';
      const {value,truncated,handle}=await measureAsync('resultProjection',()=>toolReply(response,name,resultMemo));
      if(handle){
        continuationHandles.set(handle.id,handle);
        consumedContinuationHandles.delete(handle.id);
        value.continuation={
          required:true,stayInCodeMode:true,directFallbackRecommended:false,
          resultHandle:handle,
          next:'Use tools.results.search(resultHandle.id, query) to filter locally, or tools.results.get(resultHandle.id,{offset,length}) to page it. Continue the workflow inside Code Mode.'
        };
      }
      if(truncated&&!handle)truncatedWithoutHandle++;
      if(projectKey&&verificationResults.has(projectKey))value.verificationEvidence=verificationResults.get(projectKey);
      if(recoveryHint&&!recoveryDelivered){value.recoveryCapsule=recoveryHint;recoveryDelivered=true;}
      // A long PowerShell argv header must not displace the HTTP status from
      // the bounded guest error. Use the short, classified native diagnosis.
      const errorText=code==='HTTP_REQUEST_FAILED'&&typeof error?.message==='string'
        ?error.message:typeof value.text==='string'?value.text:'Tool failed.';
      const reply:HarnessReply=response.isError
        ?{ok:false,error:{code,message:errorText.slice(0,700)}}
        :{ok:true,value};
      await durableSettleStep(execution,prepared.index,reply,attempts,trace);
      steps.push({tool:name,outcome:status,durationMs:Date.now()-stepStart,
        ...(response.isError||nestedFailed?{errorCode:code}:{}),...(jobId?{jobId}:{}),
        ...(truncated?{outputTruncated:true}:{}),attempts,...(coalesced?{coalesced:true}:{}),
        ...(parked?{parked:true}:{}),...(projectKey?{projectKey}:{}),
        ...(autoEscalated?{autoEscalated:true,escalationReason}:{}),
        ...(effectiveRole?{role:effectiveRole}:{}),...(effectiveSpecialty?{specialty:effectiveSpecialty}:{}),
        ...(autoSpecialist?{autoSpecialist:true}:{})});
      if(pending&&jobId)pendingJobs.push(jobId);
      if(pending&&Array.isArray(meta.jobIds))for(const id of meta.jobIds)
        if(typeof id==='string'&&!pendingJobs.includes(id))pendingJobs.push(id);
      if(activeProjectSessionId&&projectObservations.length<64)
        projectObservations.push({tool:name,args:lifecycle.args,meta});
      if(!canBatchReadCheckpoint(name,readOnly)||pending||response.isError||nestedFailed||++bufferedRecoveryReads>=8){
        bufferedRecoveryReads=0;
        await checkpointRecovery(pending?'pending':'running').catch(()=>undefined);
      }
      return reply;
    }catch(error){
      const rawCode=typeof (error as {code?:unknown})?.code==='string'?String((error as {code?:unknown}).code):undefined;
      const knownNoEffect=!!rawCode&&['CIRCUIT_OPEN','CIRCUIT_HALF_OPEN','CODE_MODE_QUEUE_TIMEOUT','CODE_MODE_RELEASED',
        'STALE_SOURCE_OBSERVATION','PREFLIGHT_BLOCKED'].includes(rawCode);
      const uncertain=controller.signal.aborted||(!readOnly&&!knownNoEffect);
      const code=controller.signal.aborted?'CODE_MODE_OUTCOME_UNCERTAIN':(rawCode??'CODE_MODE_TOOL_FAILED');
      const reply:HarnessReply={ok:false,error:{code,message:error instanceof Error?error.message.slice(0,500):'Nested tool failed.'}};
      await durableSettleStep(execution,prepared.index,reply,attempts,trace,
        uncertain?'uncertain':'error');
      steps.push({tool:name,outcome:uncertain?'uncertain':'error',
        durationMs:Date.now()-stepStart,errorCode:code,attempts,
        ...(coalesced?{coalesced:true}:{}),...(parked?{parked:true}:{}),
        ...(projectKey?{projectKey}:{}),
        ...(autoEscalated?{autoEscalated:true,escalationReason}:{}),
        ...(effectiveRole?{role:effectiveRole}:{}),...(effectiveSpecialty?{specialty:effectiveSpecialty}:{}),
        ...(autoSpecialist?{autoSpecialist:true}:{})});
      await checkpointRecovery(uncertain?'uncertain':'failed').catch(()=>undefined);
      return reply;
    }finally{activeTool=false;}
  };

  const handleRpc=async(request:RpcRequest):Promise<RpcReply>=>{
    if(controller.signal.aborted||closed)
      return {ok:false,error:{code:'CODE_MODE_CANCELLED',message:'Workflow has stopped.'}};
    if(!request||typeof request!=='object')
      return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Invalid Code Mode request.'}};
    if(request.type==='search'||request.type==='describe'){
      if(++discoveries>MAX_TOOL_DISCOVERY)
        return {ok:false,error:{code:'CODE_MODE_DISCOVERY_LIMIT',message:'Too many schema lookups.'}};
      if(request.type==='search'){
        const queryObject=request.query&&typeof request.query==='object'&&!Array.isArray(request.query)
          ?request.query as Record<string,unknown>:null;
        const query=queryObject&&Object.keys(queryObject).every(key=>key==='query')?queryObject.query:request.query;
        if(typeof query!=='string'||query.length>160)
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Search query must be a string or {query:string}, at most 160 characters.'}};
        const harnessIntent=/\b(?:help|features?|capabilities|semantic|workflow|snippet|specialist|agent|harness|trace|durable|retry|session|result|terminal|browser|fiber|roundtrip|parallel|pressure|heavy|worker|dag|worktree|coordination)\b/i.test(query);
        return {ok:true,value:search(harnessIntent?discoveryCatalog:catalogView,query)};
      }
      const name=request.name;
      if(typeof name!=='string'||!discoverableNames.has(name))
        return {ok:false,error:{code:'UNKNOWN_TOOL',message:'Tool is not available in Code Mode. Call tools.search first.'}};
      const result=describe(discoverableNames.get(name)!);
      if(limited(result,MAX_TOOL_RESPONSE).length>=MAX_TOOL_RESPONSE)
        return {ok:false,error:{code:'CODE_MODE_SCHEMA_LIMIT',message:'Tool schema is too large to include in the sandbox.'}};
      return {ok:true,value:result};
    }
    if(request.type==='parallel'){
      if(activeTool)return {ok:false,error:{code:'CODE_MODE_NESTED_PARALLEL_DENIED',
        message:'This Code Mode workflow already has a nested operation in flight.'}};
      if(!request.args||typeof request.args!=='object'||Array.isArray(request.args))
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.parallelSafe requires an argument object.'}};
      const a=request.args as Record<string,unknown>;
      if(!Array.isArray(a.calls)||a.calls.length<1||a.calls.length>16)
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.parallelSafe requires 1-16 calls.'}};
      const safeCalls:Array<Record<string,unknown>>=[];
      const planOnly=a.preflight===true;
      const rejectPlan=(code:string,message:string,index:number,tool:string):RpcReply=>planOnly
        ?{ok:true,value:{eligible:false,noCallsStarted:true,denied:{index,tool,code,message},results:[]}}
        :{ok:false,error:{code,message}};
      for(let i=0;i<a.calls.length;i++){
        const raw=a.calls[i];
        if(!raw||typeof raw!=='object'||Array.isArray(raw))
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'parallelSafe call #'+(i+1)+' must be an object.'}};
        const item=raw as Record<string,unknown>;
        const tool=typeof item.tool==='string'?item.tool:'';
        const def=names.get(tool);
        if(!parallelEligibility(def,tool).eligible)
          return rejectPlan('PARALLEL_SAFE_TOOL_DENIED','parallelSafe accepts independent verified reads and explicit run_command calls; '+(tool||'call #'+(i+1))+' is not eligible. Keep stateful calls and direct file mutations separate, or use independent outer code_mode workflows. No calls were started. See tools.describe(name).parallelSafe and tools.help("parallelism").',i,tool);
        if(!item.args||typeof item.args!=='object'||Array.isArray(item.args))
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'parallelSafe call #'+(i+1)+' requires args object.'}};
        const args=item.args as Args;
        // Blocking searches own their sessions and settle before returning.
        // Never admit a streaming search or change an explicit wait:false.
        if(tool==='start_search'&&args.wait!==undefined&&args.wait!==true)
          return rejectPlan('PARALLEL_SAFE_TOOL_DENIED','parallelSafe requires start_search with wait:true (omitted wait defaults to true here). For streaming searches use sequential tools.call or independent concurrent outer code_mode workflows. No calls were started. See tools.help("parallelism").',i,tool);
        const deps=Array.isArray(item.depends_on)?item.depends_on:[];
        if((item.depends_on!==undefined&&!Array.isArray(item.depends_on))||deps.some(x=>!Number.isInteger(x)||Number(x)<0||Number(x)>=i)||new Set(deps.map(Number)).size!==deps.length)
          return rejectPlan('INVALID_DEPENDENCY','parallelSafe depends_on must contain unique earlier zero-based call indices.',i,tool);
        safeCalls.push({tool,args:tool==='start_search'?{...args,wait:true}:args,depends_on:deps.map(Number)});
      }
      if(calls+safeCalls.length>input.max_calls)
        return rejectPlan('CODE_MODE_CALL_LIMIT','parallelSafe would exceed the nested tool call budget.',-1,'parallel_safe');
      if(planOnly){
        const requested=typeof a.max_concurrency==='number'?Math.trunc(a.max_concurrency):MAX_LIGHTWEIGHT_PARALLELISM;
        const adaptive=adaptiveTaskConcurrency(safeCalls,requested);
        return {ok:true,value:{eligible:true,noCallsStarted:true,submitted:safeCalls.length,capacity:adaptive.available,batchLimit:adaptive.effective,results:[]}};
      }
      calls+=safeCalls.length-1; // runToolCall below accounts for the wrapper call.
      for(const call of safeCalls)if(call.args&&typeof call.args==='object'&&!Array.isArray(call.args))
        rememberPaths(call.args as Args);
      const commandCalls=safeCalls.filter(call=>call.tool==='run_command').length;
      const firstArgs=safeCalls[0]?.args;
      if(firstArgs&&typeof firstArgs==='object'&&!Array.isArray(firstArgs)){
        const projectKey=await inferProjectAffinity(firstArgs as Record<string,unknown>).catch(()=>undefined);
        if(projectKey){
          await schedulerLease.setProject(projectKey,controller.signal);
          await ensurePreflight(projectKey,commandCalls?'mutation':'read','parallel_safe');
        }
      }
      const requested=typeof a.max_concurrency==='number'?Math.trunc(a.max_concurrency):MAX_LIGHTWEIGHT_PARALLELISM;
      const adaptive=adaptiveTaskConcurrency(safeCalls,requested);
      const maxConcurrency=adaptive.effective;
      lastParallelPlan={capacity:adaptive.available,submitted:safeCalls.length,
        requested:adaptive.requested,batchLimit:maxConcurrency,pressure:adaptive.pressure};
      parallelBatchCount++;
      // Deliver ordered child replies in RAM, after the normal dispatcher has
      // executed them. Keep the aggregate extra payload below 24k characters.
      const results:Array<Record<string,unknown>|null>=safeCalls.map(()=>null);
      const resultBudget=Math.floor(24_000/safeCalls.length);
      const sourceReads:Promise<void>[]=[];
      const capture=(index:number,result:ToolResult)=>{
        const tool=String(safeCalls[index].tool);
        if(!result.isError)sourceReads.push(sourceLedger.recordRead(tool,safeCalls[index].args as Args,result).catch(()=>undefined));
        const inspectedJobId=tool==='get_job'&&typeof result.structuredContent?.jobId==='string'
          ?result.structuredContent.jobId:undefined;
        if(inspectedJobId&&result.structuredContent?.pending===true&&!pendingJobs.includes(inspectedJobId))
          pendingJobs.push(inspectedJobId);
        const metadataCompacted=limited(result.structuredContent,resultBudget/2+1).length>resultBudget/2;
        const structuredContent=metadataCompacted
          ?compactStructured(result.structuredContent,tool,Math.max(200,resultBudget-1000)):result.structuredContent;
        const text=typeof structuredContent?.text==='string'?'':
          result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
        const value={text:text.slice(0,Math.floor(resultBudget/2)),isError:!!result.isError,
          pending:result.structuredContent?.pending===true,structuredContent,
          ...(inspectedJobId?{jobId:inspectedJobId}:{}),
          mediaOmitted:result.content.some(c=>c.type!=='text'),
          ...(metadataCompacted||text.length>Math.floor(resultBudget/2)||structuredContent?.outputTruncated===true?{outputTruncated:true}:{})};
        results[index]=limited(value,resultBudget+1).length<=resultBudget?value:{
          text:'Result exceeds the per-call budget. Inspect the job output or request a narrower read before deriving edits.',
          isError:!!result.isError,pending:result.structuredContent?.pending===true,outputTruncated:true,resultUnavailable:true,
          structuredContent:{outputTruncated:true,resultUnavailable:true,...(result.structuredContent?.error?{error:result.structuredContent.error}:{})},
          ...(inspectedJobId?{jobId:inspectedJobId}:{}),
        };
      };
      const reply=await runToolCall('run_parallel',{
        calls:safeCalls,max_concurrency:maxConcurrency,
        timeout_ms:typeof a.timeout_ms==='number'?a.timeout_ms:Math.min(90_000,input.max_runtime_ms),
        output_chars:typeof a.output_chars==='number'?a.output_chars:4_000,
        retain_output:true,
      },undefined,undefined,capture);
      let parallelReply=reply;
      if(reply.ok&&reply.value&&typeof reply.value==='object'){
        const value=reply.value as Record<string,unknown>;
        const meta=value.structuredContent as Record<string,unknown>|undefined;
        const ids=Array.isArray(meta?.jobIds)?meta.jobIds:[];
        const projectedResults=results.map((result,index)=>{
          const jobId=safeCalls[index].tool==='get_job'&&typeof result?.jobId==='string'?result.jobId:ids[index];
          return {...result,index,tool:safeCalls[index].tool,
            ...(result===null?{resultUnavailable:true,pending:meta?.pending===true}:{}),
            ...(typeof jobId==='string'?{jobId,next:{tool:'get_job',args:{id:jobId}}}:{})};
        });
        // Do not mutate the reply referenced by the durable step ledger.
        parallelReply={...reply,value:{...value,results:projectedResults,
          parallelism:parallelFeedback(),
          ...(commandCalls?{parallelRouting:'run_parallel',commandCalls}:{})}};
      }
      await Promise.all(sourceReads);
      await trace.event('parallel_safe',{detail:{calls:safeCalls.length,maxConcurrency,
        workloadClasses:adaptive.classes,pressure:adaptive.pressure,commandCalls,ok:reply.ok}});
      return parallelReply;
    }
    if(request.type==='semantic'){
      if(request.name!=='search'||!request.args||typeof request.args!=='object'||Array.isArray(request.args))
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.semantic.search requires an argument object.'}};
      if(++calls>input.max_calls)
        return {ok:false,error:{code:'CODE_MODE_CALL_LIMIT',message:'Nested tool call budget exhausted.'}};
      if(activeTool)return {ok:false,error:{code:'CODE_MODE_NESTED_PARALLEL_DENIED',
        message:'This Code Mode workflow already has a nested operation in flight.'}};
      activeTool=true;
      try{
        const args=request.args as {path?:unknown;query?:unknown;limit?:unknown;offset?:unknown;preview_chars?:unknown;include_preview?:unknown;refresh?:unknown};
        if(typeof args.path!=='string'||typeof args.query!=='string')
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'semantic search requires path and query strings.'}};
        rememberPaths({path:args.path});
        await schedulerLease.setProject(args.path,controller.signal);
        await ensurePreflight(args.path,'read','semantic_project_search');
        const safeArgs={path:args.path,query:args.query,
          limit:typeof args.limit==='number'?args.limit:undefined,
          offset:typeof args.offset==='number'?args.offset:undefined,
          preview_chars:typeof args.preview_chars==='number'?args.preview_chars:undefined,
          include_preview:typeof args.include_preview==='boolean'?args.include_preview:undefined,
          refresh:args.refresh===true};
        const joined=await readOnlyCoalescer.run('semantic_project_search',safeArgs,controller.signal,async()=>{
          const permit=circuitBreakers.before('semantic_project_search',safeArgs);
          try{
            const value=await semanticSearch(safeArgs);
            circuitBreakers.success(permit);
            return value;
          }catch(error){
            circuitBreakers.failure(permit,
              typeof (error as {code?:unknown})?.code==='string'?String((error as {code?:unknown}).code):'SEMANTIC_SEARCH_FAILED',
              error instanceof Error?error.message:undefined);
            throw error;
          }
        });
        if(joined.coalesced)await trace.event('read_coalesced',{tool:'semantic_project_search',
          detail:{path:args.path}});
        const value=joined.value;
        const semanticKey=args.path+'\0'+args.query;
        if(value.continuation)semanticContinuations.set(semanticKey,value.continuation as Record<string,unknown>);
        else semanticContinuations.delete(semanticKey);
        await trace.event('semantic_search',{detail:{path:args.path,query:args.query.slice(0,160),
          results:value.results.length,offset:value.page?.offset??0,hasMore:value.page?.hasMore===true,
          coalesced:joined.coalesced}});
        return {ok:true,value};
      }catch(error){
        const code=error instanceof AgentError?error.code:'SEMANTIC_SEARCH_FAILED';
        return {ok:false,error:{code,message:error instanceof Error?error.message.slice(0,600):'Semantic search failed.'}};
      }finally{activeTool=false;}
    }
    if(request.type==='snippet'){
      try{
        if(request.name==='search'){
          if(typeof request.query!=='string'||request.query.length>300)
            return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Snippet search requires a short query.'}};
          const limit=request.args&&typeof request.args==='object'&&!Array.isArray(request.args)&&
            typeof (request.args as Record<string,unknown>).limit==='number'
            ?Number((request.args as Record<string,unknown>).limit):10;
          return {ok:true,value:await searchSnippets(request.query,limit)};
        }
        if(request.name==='get'){
          const id=request.args&&typeof request.args==='object'&&!Array.isArray(request.args)
            ?(request.args as Record<string,unknown>).id:undefined;
          if(typeof id!=='string')return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Snippet get requires id or name.'}};
          const value=await getSnippet(id);
          return value?{ok:true,value}:{ok:false,error:{code:'SNIPPET_NOT_FOUND',message:'Saved workflow was not found.'}};
        }
        if(request.name==='save'){
          if(!request.args||typeof request.args!=='object'||Array.isArray(request.args))
            return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Snippet save requires an object.'}};
          const a=request.args as Record<string,unknown>;
          if(typeof a.name!=='string'||typeof a.source!=='string')
            return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Snippet save requires name and source strings.'}};
          const value=await saveSnippet({name:a.name,source:a.source,
            description:typeof a.description==='string'?a.description:undefined,
            tags:Array.isArray(a.tags)?a.tags.filter((x):x is string=>typeof x==='string'):undefined,
            tools:Array.isArray(a.tools)?a.tools.filter((x):x is string=>typeof x==='string'):undefined});
          await trace.event('snippet_saved',{detail:{id:value.id,name:value.name}});
          return {ok:true,value};
        }
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Unknown snippet operation.'}};
      }catch(error){
        const code=error instanceof AgentError?error.code:'SNIPPET_FAILED';
        return {ok:false,error:{code,message:error instanceof Error?error.message.slice(0,600):'Snippet operation failed.'}};
      }
    }
    if(request.type==='step'){
      try{
        if(typeof request.name!=='string')
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Durable step requires a name.'}};
        const a=request.args&&typeof request.args==='object'&&!Array.isArray(request.args)
          ?request.args as Record<string,unknown>:{};
        if(a.op==='get')return {ok:true,value:await durableNamedStepGet(execution,request.name,trace)};
        if(a.op==='save')return {ok:true,value:await durableNamedStepSave(execution,request.name,a.value,trace)};
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Durable step operation must be get or save.'}};
      }catch(error){
        const code=error instanceof AgentError?error.code:'DURABLE_STEP_FAILED';
        return {ok:false,error:{code,message:error instanceof Error?error.message.slice(0,600):'Durable step failed.'}};
      }
    }
    if(request.type==='workflow'){
      if(request.name!=='match'||typeof request.query!=='string'||request.query.length<2||request.query.length>500)
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Workflow match requires a 2-500 character query.'}};
      const match=await selectSavedWorkflow(request.query);
      if(!match)return {ok:true,value:{found:false}};
      await trace.event('workflow_auto_match',{detail:{id:match.id,name:match.name,score:match.matchScore}});
      return {ok:true,value:{found:true,id:match.id,name:match.name,score:match.matchScore,
        description:match.description,tags:match.tags,source:match.source,...('builtIn' in match?{builtIn:true,requiresFreshInputs:true}:{})}};
    }
    if(request.type==='roundtrip'){
      const a=request.args&&typeof request.args==='object'&&!Array.isArray(request.args)
        ?request.args as Record<string,unknown>:{};
      try{
        if(request.name==='script_load'){
          // This reads explicitly requested, hash-pinned JavaScript only.
          // The returned source is evaluated in the EXISTING QuickJS guest,
          // never in Node or a shell. No automatic script discovery/execution.
          if(activeTool)return {ok:false,error:{code:'CODE_MODE_NESTED_PARALLEL_DENIED',message:'Await the active nested call before loading a script.'}};
          if(++calls>input.max_calls||++scriptLoads>4)return {ok:false,error:{code:'CODE_MODE_CALL_LIMIT',message:'Script-load or nested-call budget exhausted (up to 4 file scripts).'}};
          if(typeof a.path!=='string'||typeof a.expected_sha256!=='string'||!/^[a-f0-9]{64}$/i.test(a.expected_sha256))
            return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.scripts.run requires an allowed path and exact expected_sha256 from read_code_file.'}};
          activeTool=true;
          try{
            const f=await withCallContext({...parent??{id:workflowId,remote:false,client:null},signal:controller.signal},()=>withSourceBufferScope(async()=>{
              const canonical=await validatePath(a.path as string);
              if(sensitive(canonical))throw new AgentError('PATH_NOT_ALLOWED','Sensitive files cannot be loaded as scripts.');
              const snapshot=await textFile(canonical,MAX_FILE_SCRIPT_BYTES);
              const current=await validatePath(a.path as string);
              if((process.platform==='win32'?current.toLowerCase():current)!==(process.platform==='win32'?snapshot.path.toLowerCase():snapshot.path))throw new AgentError('PATH_CHANGED','Script target changed during loading.');
              if(snapshot.sha256!==String(a.expected_sha256).toLowerCase())throw new AgentError('FILE_CONFLICT','Script SHA-256 changed. Read and review the current source before loading.');
              controller.signal.throwIfAborted();return {source:normalizeCodeModeSource(snapshot.text),sha256:snapshot.sha256};
            }));
            controller.signal.throwIfAborted();return {ok:true,value:f};
          }finally{activeTool=false;}
        }
        if(request.name==='session_open'){
          const record=await openProjectSession({
            name:typeof a.name==='string'?a.name:undefined,
            root:typeof a.root==='string'?a.root:undefined,
            state:a.state&&typeof a.state==='object'&&!Array.isArray(a.state)?a.state as Record<string,unknown>:undefined,
          });
          activeProjectSessionId=record.id;
          if(record.root)await schedulerLease.setProject(record.root,controller.signal);
          await trace.event('project_session_open',{detail:{id:record.id,name:record.name,root:record.root}});
          return {ok:true,value:record};
        }
        if(request.name==='session_get'){
          const id=typeof a.id==='string'?a.id:typeof a.name==='string'?a.name:'';
          if(!id)return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Project session get requires id or name.'}};
          const record=await getProjectSession(id);
          if(!record)return {ok:false,error:{code:'PROJECT_SESSION_NOT_FOUND',message:'Persistent project session was not found.'}};
          activeProjectSessionId=record.id;
          if(record.root)await schedulerLease.setProject(record.root,controller.signal);
          return {ok:true,value:record};
        }
        if(request.name==='session_update'){
          const id=typeof a.id==='string'?a.id:'';
          if(!id||!a.patch||typeof a.patch!=='object'||Array.isArray(a.patch))
            return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Project session update requires id and patch object.'}};
          const record=await updateProjectSession(id,a.patch as Record<string,unknown>);
          activeProjectSessionId=record.id;
          if(record.root)await schedulerLease.setProject(record.root,controller.signal);
          return {ok:true,value:record};
        }
        if(request.name==='session_list')
          return {ok:true,value:await listProjectSessions(typeof a.limit==='number'?a.limit:20)};
        if(request.name==='result_store')
          return {ok:true,value:await putResultHandle(a.value,typeof a.label==='string'?a.label:'result')};
        if(request.name==='result_get'){
          if(typeof a.id!=='string')return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Result handle get requires id.'}};
          const value=await readResultHandle({id:a.id,
            offset:typeof a.offset==='number'?a.offset:undefined,length:typeof a.length==='number'?a.length:undefined,
            query:typeof a.query==='string'?a.query:undefined,
            limit:typeof a.limit==='number'?a.limit:undefined,contextBefore:typeof a.contextBefore==='number'?a.contextBefore:undefined,contextAfter:typeof a.contextAfter==='number'?a.contextAfter:undefined,caseSensitive:a.caseSensitive===true,peek:a.peek===true});
          consumedContinuationHandles.add(a.id);
          return {ok:true,value};
        }
        if(request.name==='result_drop'){
          if(typeof a.id!=='string')return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Result handle drop requires id.'}};
          resultMemo.forget(a.id);continuationHandles.delete(a.id);consumedContinuationHandles.delete(a.id);
          return {ok:true,value:await dropResultHandle(a.id)};
        }
        if(request.name==='terminal'){
          const op=typeof a.op==='string'?a.op:'get',name=typeof a.name==='string'?a.name:'';
          if(op==='list')return {ok:true,value:await listResourceAliases('terminal')};
          if(!name)return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Reusable terminal requires a name.'}};
          if(op==='forget')return {ok:true,value:await forgetResourceAlias('terminal',name)};
          const alias=await getResourceAlias('terminal',name);
          if(op==='get')return alias?{ok:true,value:alias}:{ok:false,error:{code:'SESSION_ALIAS_NOT_FOUND',message:'Reusable terminal alias was not found.'}};
          if(op==='read'){
            const sessionId=alias?.reference.sessionId;
            if(typeof sessionId!=='string')return {ok:false,error:{code:'SESSION_ALIAS_NOT_FOUND',message:'Reusable terminal alias has no session ID.'}};
            return runToolCall('read_process_output',{session_id:sessionId,cursor:typeof a.cursor==='number'?a.cursor:0,
              length:typeof a.length==='number'?a.length:200,timeout_ms:0});
          }
          if(op==='send'){
            const sessionId=alias?.reference.sessionId;
            if(typeof sessionId!=='string'||typeof a.input!=='string')
              return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Reusable terminal send requires an existing alias and input.'}};
            return runToolCall('interact_with_process',{session_id:sessionId,input:a.input,timeout_ms:3000});
          }
          if(op==='start'){
            if(alias&&typeof alias.reference.sessionId==='string'){
              const probe=await runToolCall('read_process_output',{session_id:alias.reference.sessionId,cursor:0,length:1,timeout_ms:0});
              const probeValue=probe.ok&&probe.value&&typeof probe.value==='object'?probe.value as Record<string,unknown>:null;
              const structured=probeValue?.structuredContent&&typeof probeValue.structuredContent==='object'
                ?probeValue.structuredContent as Record<string,unknown>:null;
              if(probe.ok&&structured?.processRunning===true)
                return {ok:true,value:{reused:true,alias,probe:probe.value}};
            }
            if(!a.startArgs||typeof a.startArgs!=='object'||Array.isArray(a.startArgs))
              return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Starting a reusable terminal requires startArgs for start_process.'}};
            const startedReply=await runToolCall('start_process',a.startArgs as Args);
            if(!startedReply.ok)return startedReply;
            const startedValue=startedReply.value&&typeof startedReply.value==='object'?startedReply.value as Record<string,unknown>:{};
            const structured=startedValue.structuredContent&&typeof startedValue.structuredContent==='object'
              ?startedValue.structuredContent as Record<string,unknown>:{};
            if(typeof structured.sessionId!=='string')
              return {ok:false,error:{code:'SESSION_ID_MISSING',message:'start_process did not return a stable session ID.'}};
            const saved=await saveResourceAlias({kind:'terminal',name,reference:{sessionId:structured.sessionId,pid:structured.pid},
              metadata:{startedAt:Date.now()}});
            return {ok:true,value:{reused:false,alias:saved,result:startedReply.value}};
          }
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Unknown reusable terminal operation.'}};
        }
        if(request.name==='browser'){
          const op=typeof a.op==='string'?a.op:'get',name=typeof a.name==='string'?a.name:'';
          if(op==='list')return {ok:true,value:await listResourceAliases('browser')};
          if(!name)return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Reusable browser requires a name.'}};
          if(op==='forget')return {ok:true,value:await forgetResourceAlias('browser',name)};
          let alias=await getResourceAlias('browser',name);
          if(op==='bind'){
            if(typeof a.plugin!=='string')return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Browser bind requires plugin id.'}};
            alias=await saveResourceAlias({kind:'browser',name,reference:{plugin:a.plugin},
              metadata:a.metadata&&typeof a.metadata==='object'&&!Array.isArray(a.metadata)?a.metadata as Record<string,unknown>:{}});
            return {ok:true,value:alias};
          }
          if(op==='get')return alias?{ok:true,value:alias}:{ok:false,error:{code:'SESSION_ALIAS_NOT_FOUND',message:'Reusable browser alias was not found.'}};
          if(op==='call'){
            const plugin=typeof a.plugin==='string'?a.plugin:alias?.reference.plugin;
            if(typeof plugin!=='string'||typeof a.tool!=='string')
              return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Browser call requires a bound plugin and tool.'}};
            if(!alias)alias=await saveResourceAlias({kind:'browser',name,reference:{plugin},metadata:{}});
            return runToolCall('call_plugin_tool',{plugin,tool:a.tool,
              args:a.args&&typeof a.args==='object'&&!Array.isArray(a.args)?a.args as Record<string,unknown>:{}});
          }
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Unknown reusable browser operation.'}};
        }
        if(request.name==='fiber'){
          const op=typeof a.op==='string'?a.op:'status';
          if(op==='list')return {ok:true,value:await listFibers(typeof a.limit==='number'?a.limit:20)};
          const name=typeof a.name==='string'?a.name:'';
          if(!name)return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Durable fiber requires a name.'}};
          let fiber=await getFiber(name);
          if(op==='create'||(!fiber&&Array.isArray(a.steps))){
            if(!Array.isArray(a.steps))return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Fiber create requires steps.'}};
            fiber=await createFiber({name,steps:a.steps.filter(x=>x&&typeof x==='object'&&!Array.isArray(x)) as Array<Record<string,unknown>>,
              continueOnError:a.continue_on_error===true,timeoutMs:typeof a.timeout_ms==='number'?a.timeout_ms:undefined});
            if(op==='create')return {ok:true,value:fiber};
          }
          if(!fiber)return {ok:false,error:{code:'FIBER_NOT_FOUND',message:'Durable fiber was not found.'}};
          const reconcile=async()=>{
            if(!fiber!.currentJobId)return fiber!;
            const job=await runToolCall('get_job',{id:fiber!.currentJobId,output_chars:1500,step_limit:1});
            if(!job.ok)return fiber!;
            const v=job.value&&typeof job.value==='object'?job.value as Record<string,unknown>:{};
            const sc=v.structuredContent&&typeof v.structuredContent==='object'?v.structuredContent as Record<string,unknown>:{};
            const status=typeof sc.status==='string'?sc.status:undefined;
            const results=typeof sc.results==='number'?Math.max(0,Math.trunc(sc.results)):0;
            const base=fiber!.jobStartStep??fiber!.completedSteps;
            fiber=await updateFiber(fiber!.id,{completedSteps:Math.min(fiber!.steps.length,base+results),
              lastJobStatus:status,currentJobId:status&&['queued','running'].includes(status)?fiber!.currentJobId:undefined,
              status:status==='succeeded'?'succeeded':status==='failed'?'failed':status==='cancelled'?'cancelled':
                status==='interrupted'||status==='timed_out'?'interrupted':status==='queued'||status==='running'?'running':fiber!.status});
            return fiber!;
          };
          if(op==='status')return {ok:true,value:await reconcile()};
          if(op==='wait'){
            if(!fiber.currentJobId)return {ok:true,value:fiber};
            await runToolCall('wait_jobs',{ids:[fiber.currentJobId],timeout_ms:typeof a.wait_ms==='number'?a.wait_ms:5000,output_chars:2000});
            return {ok:true,value:await reconcile()};
          }
          if(op==='start'||op==='resume'){
            await reconcile();
            if(fiber.status==='running')return {ok:true,value:fiber};
            if(fiber.status==='succeeded')return {ok:true,value:fiber};
            const remaining=fiber.steps.slice(fiber.completedSteps);
            if(!remaining.length){
              fiber=await updateFiber(fiber.id,{status:'succeeded'});
              return {ok:true,value:fiber};
            }
            if(op==='resume'&&fiber.status==='interrupted'){
              const safe=remaining.every(step=>{
                if(typeof step.tool!=='string')return false;
                return names.get(step.tool)?.annotations?.readOnlyHint===true;
              });
              if(!safe)return {ok:false,error:{code:'FIBER_MUTATION_UNCERTAIN',
                message:'Interrupted fiber has command or non-read-only steps remaining. Inspect effects before starting a fresh fiber; no automatic replay occurred.'}};
            }
            const spawned=await runToolCall('spawn_job',{steps:remaining,label:'fiber:'+fiber.name,
              group:'fiber-'+fiber.id.slice(0,12),continue_on_error:fiber.continueOnError,timeout_ms:fiber.timeoutMs});
            if(!spawned.ok)return spawned;
            const v=spawned.value&&typeof spawned.value==='object'?spawned.value as Record<string,unknown>:{};
            const sc=v.structuredContent&&typeof v.structuredContent==='object'?v.structuredContent as Record<string,unknown>:{};
            if(typeof sc.jobId!=='string')return {ok:false,error:{code:'FIBER_JOB_ID_MISSING',message:'Background job did not return a job ID.'}};
            fiber=await updateFiber(fiber.id,{status:'running',currentJobId:sc.jobId,jobStartStep:fiber.completedSteps,
              jobIds:[...fiber.jobIds,sc.jobId].slice(-16)});
            await trace.event('fiber_started',{detail:{name:fiber.name,jobId:sc.jobId,remaining:remaining.length}});
            return {ok:true,value:fiber};
          }
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Unknown durable fiber operation.'}};
        }
        if(request.name==='status')return {ok:true,value:await roundTripAcceleratorStatus()};
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Unknown round-trip accelerator operation.'}};
      }catch(error){
        const code=error instanceof AgentError?error.code:'ROUNDTRIP_ACCELERATOR_FAILED';
        return {ok:false,error:{code,message:error instanceof Error?error.message.slice(0,700):'Round-trip accelerator operation failed.'}};
      }
    }
    if(request.type==='harness'&&request.name==='help'){
      const a=request.args&&typeof request.args==='object'&&!Array.isArray(request.args)?request.args as Args:{};
      const topic=a.topic??'overview';
      if(typeof topic!=='string'||topic.length>160)
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Code Mode help topic must be a string of at most 160 characters.'}};
      const tool=discoverableNames.get(topic.trim());
      if(tool)return {ok:true,value:describe(tool)};
      return {ok:true,value:codeModeHelp(topic)};
    }
    if(request.type==='harness'&&request.name==='status')
      return {ok:true,value:{...(await harnessVNextStatus()),roundtrip:await roundTripAcceleratorStatus(),
        livePressure:systemPressureStatus(),heavyTaskPolicy:heavyTaskPolicyStatus(),
        specialistPolicy:specialistPolicyStatus(),currentSpecialistRouting:specialistPolicy.summary()}};
    if(request.type==='trace'&&request.name==='current')
      return {ok:true,value:trace.snapshot()};
    if(request.type==='agent'){
      if(request.name==='roles')return {ok:true,value:specialistRoles()};
      if(request.name!=='run'||!request.args||typeof request.args!=='object'||Array.isArray(request.args))
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.agent.run requires an argument object.'}};
      const a=request.args as Record<string,unknown>;
      const role=typeof a.role==='string'?a.role:'';
      const specialty=typeof a.specialty==='string'?a.specialty.trim().slice(0,64):'';
      const task=typeof a.task==='string'?a.task.slice(0,1000):'';
      const childSteps=Array.isArray(a.steps)?a.steps:[];
      if(!specialistRoles().some(r=>r.role===role)||!task||childSteps.length<1||childSteps.length>16)
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Specialist run requires role, task and 1-16 steps.'}};
      const results:Record<string,unknown>[]=[];
      specialistPolicy.recordExplicit(role,specialty||undefined);
      await trace.event('specialist_start',{detail:{role,specialty:specialty||undefined,task,steps:childSteps.length}});
      for(let i=0;i<childSteps.length;i++){
        const raw=childSteps[i];
        if(!raw||typeof raw!=='object'||Array.isArray(raw))
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Each specialist step must be an object.'}};
        const step=raw as Record<string,unknown>;
        if(typeof step.tool!=='string'||!step.args||typeof step.args!=='object'||Array.isArray(step.args))
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'Each specialist step requires tool and args.'}};
        const reply=await runToolCall(step.tool,step.args as Args,role,specialty||undefined);
        results.push({index:i,tool:step.tool,ok:reply.ok,...(reply.ok?{value:reply.value}:{error:reply.error})});
        if(!reply.ok&&a.continue_on_error!==true)break;
      }
      await trace.event('specialist_finish',{detail:{role,specialty:specialty||undefined,task,completed:results.length,
        errors:results.filter(x=>x.ok===false).length}});
      return {ok:true,value:{role,...(specialty?{specialty}:{}),task,results,completed:results.length,
        allSucceeded:results.every(x=>x.ok===true),separateModel:false,
        note:'Local specialist execution context; it uses the parent-authored plan and existing BRC tools, not another LLM.'}};
    }
    if(request.type==='call'){
      if(typeof request.name!=='string'||!request.args||typeof request.args!=='object'||Array.isArray(request.args))
        return {ok:false,error:{code:'INVALID_ARGUMENT',message:'tools.call requires a permitted tool name and argument object.'}};
      const virtualArgs=request.args as Record<string,unknown>;
      if(request.name==='code_mode_help')
        return handleRpc({type:'harness',name:'help',args:virtualArgs});
      if(request.name==='parallel_safe')
        return handleRpc({type:'parallel',args:virtualArgs});
      if(request.name==='semantic_project_search')
        return handleRpc({type:'semantic',name:'search',args:virtualArgs});
      if(request.name==='saved_workflow_search'){
        if(typeof virtualArgs.query!=='string')
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'saved_workflow_search requires query.'}};
        return handleRpc({type:'snippet',name:'search',query:virtualArgs.query,args:{limit:virtualArgs.limit}});
      }
      if(request.name==='saved_workflow_get')
        return handleRpc({type:'snippet',name:'get',args:{id:virtualArgs.id}});
      if(request.name==='saved_workflow_save')
        return handleRpc({type:'snippet',name:'save',args:virtualArgs});
      if(request.name==='specialist_agent')
        return handleRpc({type:'agent',name:'run',args:virtualArgs});
      if(request.name==='project_session'){
        const op=typeof virtualArgs.op==='string'?virtualArgs.op:'get';
        return handleRpc({type:'roundtrip',name:'session_'+op,args:virtualArgs});
      }
      if(request.name==='durable_step'){
        if(typeof virtualArgs.name!=='string')
          return {ok:false,error:{code:'INVALID_ARGUMENT',message:'durable_step requires name. Prefer tools.step(name, async()=>...).'}};
        return handleRpc({type:'step',name:virtualArgs.name,args:{op:'get'}});
      }
      if(request.name==='result_handle'){
        const op=typeof virtualArgs.op==='string'?virtualArgs.op:'get';
        return handleRpc({type:'roundtrip',name:'result_'+op,args:virtualArgs});
      }
      if(request.name==='reusable_terminal')
        return handleRpc({type:'roundtrip',name:'terminal',args:virtualArgs});
      if(request.name==='reusable_browser')
        return handleRpc({type:'roundtrip',name:'browser',args:virtualArgs});
      if(request.name==='durable_fiber')
        return handleRpc({type:'roundtrip',name:'fiber',args:virtualArgs});
      if(request.name==='roundtrip_status')
        return handleRpc({type:'roundtrip',name:'status',args:{}});
      if(request.name==='harness_status')
        return handleRpc({type:'harness',name:'status',args:{}});
      if(request.name==='workflow_trace')
        return handleRpc({type:'trace',name:'current',args:{}});
      return runToolCall(request.name,request.args as Args);
    }
    return {ok:false,error:{code:'CODE_MODE_TOOL_DENIED',message:'Unknown or unavailable Code Mode operation.'}};
  };

  let worker:Worker|undefined;
  let timer:NodeJS.Timeout|undefined;
  let abortListener:(()=>void)|undefined;
  try {
    return await new Promise<ToolResult>((resolve)=>{
      let settled=false;
      const clean=()=>{
        if(timer)clearTimeout(timer);
        if(abortListener)outerSignal?.removeEventListener('abort',abortListener);
        closed=true;
      };
      const finish=(out:ToolResult)=>{
        if(settled)return;
        settled=true;clean();resolve(out);
        void worker?.terminate().catch(()=>undefined);
      };
      const finishPersisted=(status:'completed'|'failed'|'cancelled'|'uncertain',out:ToolResult,result:unknown)=>{
        if(settled)return;
        const capsuleStatus:RecoveryStatus=status==='completed'
          ?(pendingJobs.length?'pending':'completed'):status;
        const writes:Promise<unknown>[]=[
          measureAsync('durableFinish',()=>finishDurableExecution(execution,status,result,trace)),
          checkpointRecovery(capsuleStatus),
        ];
        if(activeProjectSessionId&&projectObservations.length)
          writes.push(observeProjectSessionBatch(activeProjectSessionId,projectObservations));
        void Promise.allSettled(writes).finally(()=>finish(out));
      };
      const failureWithSteps=(code:string,message:string)=>{
        const out=blocked(code,message,steps);
        out.structuredContent={...out.structuredContent,workflowId,
          scheduler:{waitedMs:schedulerLease.waitedMs,activeLimitAtStart:schedulerLease.activeLimitAtStart},
          modelState:modelState(code==='CODE_MODE_CANCELLED'?'cancelled':'failed')};
        return out;
      };
      const stop=(code:string,message:string)=>{
        if(settled)return;
        controller.abort();
        worker?.postMessage({type:'cancel'});
        const out=failureWithSteps(code,
          message+(activeTool?' One nested tool may still be running; verify effects before retrying.':''));
        finishPersisted(code==='CODE_MODE_CANCELLED'?'cancelled':'uncertain',out,{code,message});
      };
      abortListener=()=>stop('CODE_MODE_CANCELLED','The workflow was cancelled.');
      outerSignal?.addEventListener('abort',abortListener,{once:true});
      timer=setTimeout(()=>stop('CODE_MODE_TIMEOUT',
        'The Code Mode deadline expired. Use spawn_job for a long build or test.'),input.max_runtime_ms);

      const workerStarted=performance.now();let firstMessage=true;
      try{
        worker=new Worker(new URL('./code-mode-worker.js',import.meta.url),{
          workerData:{source:input.source,deadline:Date.now()+input.max_runtime_ms},
          resourceLimits:{maxOldGenerationSizeMb:96,maxYoungGenerationSizeMb:16,stackSizeMb:2},
        });
      }catch(error){
        const message=error instanceof Error?error.message:'Could not start the sandbox.';
        const out=failureWithSteps('CODE_MODE_START_FAILED',message);
        finishPersisted('failed',out,{code:'CODE_MODE_START_FAILED',message});
        return;
      }
      worker.on('message',async (message:WorkerMessage)=>{
        if(firstMessage){firstMessage=false;recordDuration('workerFirstMessage',performance.now()-workerStarted);}
        if(settled)return;
        if(message?.type==='rpc'){
          void handleRpc(message.request).then(reply=>{
            if(!reply.ok&&reply.error){
              const key=(reply.error.code+': '+reply.error.message).slice(0,900);
              bridgeFailures.delete(key);bridgeFailures.set(key,reply.error.code);
              if(bridgeFailures.size>16)bridgeFailures.delete(bridgeFailures.keys().next().value!);
            }
            if(!settled)worker?.postMessage({type:'reply',id:message.id,reply});
          }).catch(error=>{
            if(!settled)worker?.postMessage({type:'reply',id:message.id,reply:{
              ok:false,error:{code:'CODE_MODE_BRIDGE_FAILED',
                message:error instanceof Error?error.message.slice(0,300):'RPC failed.'}}});
          });
          return;
        }
        if(message?.type==='error'){
          const failedSteps=steps.filter(s=>s.outcome==='error'||s.outcome==='uncertain');
          if(failedSteps.length){
            const last=failedSteps.at(-1)!;
            const messageText=message.message.slice(0,900);
            const out:ToolResult={
              content:[{type:'text',text:'CODE MODE STOPPED ON STEP ERROR | '+steps.length+
                ' local tool call(s) | '+(Date.now()-started)+' ms\n'+messageText}],
              structuredContent:{
                steps,completedCalls:steps.length,status:'stopped_on_step_error',
                allCallsSucceeded:false,pending:false,pendingJobs:[],
                executionCompleted:true,stoppedOnError:true,
                errorCode:last.errorCode??'TOOL_FAILED',
                workflowId,executionId:execution.id,traceId:trace.record.id,resumed,
                scheduler:{waitedMs:schedulerLease.waitedMs,activeLimitAtStart:schedulerLease.activeLimitAtStart},
                retries:trace.record.retries,replayedSteps:trace.record.replayedSteps,
                modelState:modelState('stopped_on_step_error'),
                ...(continuationState()?{continuation:continuationState()}:{}),
                automaticRetry:{enabled:true,safeReadOnlyOnly:true,maxAttempts:3},
              },
            };
            finishPersisted(failedSteps.some(s=>s.outcome==='uncertain')?'uncertain':'failed',
              out,{message:messageText,errorCode:last.errorCode??'TOOL_FAILED'});
            return;
          }
          const out=failureWithSteps('CODE_MODE_SCRIPT_FAILED',message.message.slice(0,900));
          out.structuredContent={...out.structuredContent,executionId:execution.id,traceId:trace.record.id,resumed};
          const causeCode=bridgeFailures.get(message.message.slice(0,900));
          if(!causeCode){
            const guest=message.diagnostic;
            const diagnostic=guest?.phase==='compile'&&guest.name==='SyntaxError'?scriptDiagnostic('syntax error'):scriptDiagnostic(message.message);
            out.structuredContent.scriptDiagnostic=diagnostic.kind;
            if(guest){
              out.structuredContent.scriptPhase=guest.phase;
              if(guest.name)out.structuredContent.scriptErrorName=guest.name;
              if(guest.line!==undefined)out.structuredContent.scriptLocation={line:guest.line,...(guest.column!==undefined?{column:guest.column}:{}),scope:'inline workflow'};
              if(guest.phase==='compile')out.structuredContent.noCallsStarted=true;
            }
            out.structuredContent.recovery={automaticRetry:false,suggestion:diagnostic.suggestion,...(steps.length?{lastCompletedTool:steps.at(-1)?.tool}:{})};
            out.content.push({type:'text',text:'SCRIPT RECOVERY: '+diagnostic.suggestion});
          }
          if(causeCode){
            const original=out.structuredContent.error as Record<string,unknown>;
            const guidance=failure(new AgentError(causeCode,message.message.slice(0,900))).structuredContent?.recovery;
            out.structuredContent.error={...original,causeCode};
            if(guidance)out.structuredContent.recovery=guidance;
          }
          finishPersisted('failed',out,{message:message.message.slice(0,900)});
          return;
        }
        if(message?.type==='done'){
          const envelope=message.value&&typeof message.value==='object'&&!Array.isArray(message.value)
            ?message.value as Record<string,unknown>:null;
          const resultValue=envelope&&Object.prototype.hasOwnProperty.call(envelope,'value')
            ?envelope.value:message.value;
          const unawaitedCalls=envelope&&typeof envelope.unawaitedCalls==='number'
            ?Math.max(0,Math.trunc(envelope.unawaitedCalls)):0;
          const fullRendered=limited(resultValue,Number.MAX_SAFE_INTEGER);
          const finalHandle=await maybePutResultHandle(resultValue,'code_mode_final',18_000).catch(()=>null);
          const outputTruncated=fullRendered.length>MAX_FINAL_RESPONSE||!!finalHandle;
          const continuation=continuationState(finalHandle??undefined);
          const rendered=finalHandle
            ?adaptiveFinalText(fullRendered,6_000)+'\n[Full final result retained in local resultHandle '+finalHandle.id+'. Continue inside Code Mode with tools.results.search/get; direct fallback is not recommended just because this output is large.]'
            :outputTruncated
              ?fullRendered.slice(0,MAX_FINAL_RESPONSE)+'\n[CODE MODE RESULT TRUNCATED: stay in Code Mode and return a smaller summary/page; do not switch to direct fallback solely because of size.]'
              :fullRendered;
          const pending=pendingJobs.length>0;
          const failedSteps=steps.filter(s=>s.outcome==='error'||s.outcome==='uncertain');
          // A script may catch a failed tool response and continue. Do not
          // present that as an entirely clean coding/testing run.
          const status=pending?'pending_jobs':failedSteps.length?'completed_with_step_errors':'completed';
          const summary='CODE MODE '+status.toUpperCase().replaceAll('_',' ')+
            ' | '+steps.length+' local tool call(s) | '+(Date.now()-started)+' ms'+
            (failedSteps.length?' | '+failedSteps.length+' failed/uncertain step(s)':'')+
            (unawaitedCalls?' | drained '+unawaitedCalls+' detached call(s)':'')+
            (outputTruncated?' | local continuation available':'')+
            (continuation?.required?' | stay in code_mode':'')+
            (resumed?' | durable resume':'')+
            (pending?' | inspect jobs: '+pendingJobs.join(', '):'');
          const parallelism=parallelFeedback();
          const parallelLine=parallelism?'\nPARALLEL PLAN | capacity '+parallelism.capacity+
            ' | submitted '+parallelism.submitted+' | requested '+parallelism.requested+
            ' | batch limit '+parallelism.batchLimit+'\n'+(parallelism.guidance??''):'';
          const fullReport=input.report==='full'||process.env.BRC_CODE_MODE_STEP_REPORT==='full'||resultPresentationMode()==='legacy';
          const stepReport=compactReadStepReport(steps,fullReport);
          // The exact returned value is already in structuredContent.result.
          // Do not duplicate large clean results in text unless legacy/full is requested.
          const duplicate=!fullReport&&!pending&&!failedSteps.length&&!outputTruncated&&rendered.length>2048;
          const finalText=duplicate?'Full result is available in structuredContent.result (duplicate text omitted).':rendered;
          const omitted=stepReport.stepReport?.omittedSuccessfulReads??0;
          const out:ToolResult={
            content:[{type:'text',text:summary+parallelLine+(omitted?' | '+omitted+' repeated read reports compacted':'')+'\n'+finalText}],
            structuredContent:{
              result:outputTruncated?undefined:resultValue,...(finalHandle?{resultHandle:finalHandle}:{}),
              ...stepReport,completedCalls:steps.length,
              status,allCallsSucceeded:failedSteps.length===0,
              pending,pendingJobs,executionCompleted:!pending,
              unawaitedCallsDrained:unawaitedCalls,outputTruncated,
              workflowId,executionId:execution.id,traceId:trace.record.id,resumed,
              scheduler:{waitedMs:schedulerLease.waitedMs,activeLimitAtStart:schedulerLease.activeLimitAtStart},
              retries:trace.record.retries,replayedSteps:trace.record.replayedSteps,
              specialistPolicy:specialistPolicy.summary(),
              ...(parallelism?{parallelism}:{}),
              modelState:modelState(status,outputTruncated),
              ...(continuation?{continuation}:{}),
              storage:{harnessStateMaxBytes:30*1024*1024,semanticCacheMaxBytes:64*1024*1024},
              automaticRetry:{enabled:true,safeReadOnlyOnly:true,maxAttempts:3},
            },
          };
          if(!failedSteps.length&&!pending)
            void autoSaveSuccessfulWorkflow(input.source,steps.map(s=>s.tool)).catch(()=>undefined);
          finishPersisted('completed',out,{status,result:outputTruncated?'[truncated]':resultValue});
        }
      });
      worker.on('error',error=>{
        const message=error.message.slice(0,500);
        const out=failureWithSteps('CODE_MODE_WORKER_FAILED',message);
        finishPersisted(activeTool?'uncertain':'failed',out,{code:'CODE_MODE_WORKER_FAILED',message});
      });
      worker.on('exit',code=>{
        if(!settled){
          const message='The sandbox exited before returning a result (exit '+code+').';
          const out=failureWithSteps('CODE_MODE_WORKER_EXITED',message);
          finishPersisted(activeTool?'uncertain':'failed',out,{code:'CODE_MODE_WORKER_EXITED',message});
        }
      });
      if(outerSignal?.aborted)stop('CODE_MODE_CANCELLED','The workflow was cancelled.');
    });
  }finally{
    if(!controller.signal.aborted)controller.abort();
    schedulerLease.release();
  }
}
