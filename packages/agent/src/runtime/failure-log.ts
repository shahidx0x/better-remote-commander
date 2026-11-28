/**
 * Opt-in local failure-only diagnostic log.
 *
 * Keep ONLY the latest 100 failures total (not daily or per session).
 * No backup, unbounded history, raw arguments, code, filenames, paths,
 * credentials, tool results or network telemetry.
 * Disabled by default; set BRC_ERROR_LOG=1 locally to opt in.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
export const MAX_FAILURE_LOG_ENTRIES=100;
const MAX_EXISTING_FILE_BYTES=512*1024;
let pending:Promise<void>=Promise.resolve();
let queued:Failure[]=[];
let scheduled=false;

const explanations:Record<string,string>={
  CODE_MODE_SCRIPT_FAILED:'guest JavaScript failed; inspect the returned script error and tools.help("errors"); verify exact tool schemas and response.structuredContent fields',
  PARALLEL_SAFE_TOOL_DENIED:'parallelSafe rejected an ineligible call; verified reads, blocking start_search and explicit run_command are supported; keep cursors/direct file mutations separate',
  CODE_MODE_TOOL_DENIED:'tool is not available in Code Mode; discover the permitted tool schema first',
  CODE_MODE_CALL_LIMIT:'workflow exceeded its nested tool-call budget; split the work or request a supported max_calls limit',
  CODE_MODE_NESTED_PARALLEL_DENIED:'ordinary nested calls overlap; use tools.parallelSafe for eligible reads, run_parallel for commands or concurrent outer code_mode workflows',
  CODE_MODE_OUTPUT_LIMIT:'guest output exceeded its bounded result budget; use local result handles/pages and return a compact summary',
  CODE_MODE_UNAWAITED_CALLS:'guest returned with pending local calls; await every operation or an approved parallel helper before returning',
  EDIT_MISMATCH:'exact edit anchors did not match current source; re-read source/hash and correct unique context and whitespace',
  PATCH_SYNTAX:'patch grammar is invalid; describe apply_patch and use exact directives without Markdown fences',
  PATCH_CONTEXT_MISMATCH:'patch context did not uniquely match current source; re-read affected lines and use exact unique context',
  SEARCH_INVALID_PATTERN:'ripgrep rejected the regex; correct it or set literalSearch=true',
  SEARCH_INVALID_GLOB:'ripgrep rejected the filename glob; correct the wildcard syntax',
  SEARCH_RIPGREP_UNAVAILABLE:'ripgrep executable unavailable; install rg or configure BRC_RG_PATH',
  SEARCH_START_FAILED:'ripgrep could not start; check executable path and permission',
  SEARCH_ACCESS_DENIED:'search root is inaccessible or outside the agent allowed directories',
  SEARCH_TIMEOUT:'search exceeded its timeout; narrow the scope or pattern',
  SEARCH_BUSY:'bounded search admission queue was full or remained busy; wait for a free worker',
  SEARCH_CANCELLED:'pending search was cancelled before it started; no new ripgrep process was launched',
  SEARCH_SESSION_NOT_FOUND:'search session was missing or expired',
  SEARCH_FAILED:'search process failed; inspect the tool response for the specific cause',
  EDIT_TEXT_NOT_FOUND:'old_string did not exactly match the current file; re-read and include correct whitespace',
  EDIT_COUNT_MISMATCH:'old_string occurrence count differs from expected_replacements; use unique context',
  EDIT_PATH_INVALID:'edit target path could not be accessed or is unsupported',
  EDIT_UNSUPPORTED_RANGE:'range-based edit is not supported for this file type',
  EDIT_STRUCTURED_FAILED:'structured file edit failed; inspect the tool result and confirm current file state',
  INVALID_ARGUMENT:'tool argument validation failed; check required fields and types',
  FILE_CONFLICT:'expected_sha256 is stale or file changed during publication; re-read current source/hash',
  STALE_SOURCE_OBSERVATION:'workflow read became stale before mutation; re-read the current source before editing',
  PATH_NOT_ALLOWED:'requested path or resolved symlink/junction target is outside configured allowed directories; unchanged retries cannot fix an access denial',
  PATH_POLICY_UNAVAILABLE:'agent could not load the filesystem access policy and denied access; repair local configuration without granting unrestricted access',
  PATH_CHANGED:'file or junction target changed between validation and lock acquisition; re-check canonical destination',
  TOOL_OUTCOME_UNCERTAIN:'tool did not confirm cancellation or settlement; inspect side effects before retrying',
  OUTSIDE_ALLOWED_DIRECTORY:'agent denied access outside allowed directories',
  TOOL_FAILED:'tool returned an unclassified failure; inspect its response',
  JOB_NOT_FOUND:'job ID was never registered or has expired; use list_jobs and inspect effects before retrying',
  NESTED_JOB_TOOL:'job-control tools cannot be nested inside run_parallel; invoke separately',
  JOB_QUEUE_FULL:'job queue reached its bounded capacity; wait for current jobs before starting more',
  PLUGIN_NOT_FOUND:'unknown plugin identifier; use list_plugin_tools with no plugin to discover IDs',
  PLUGIN_NOT_MCP:'the requested plugin ID is a built-in binary, not an MCP tool server',
  PLUGIN_NOT_READY:'plugin is disabled, installing, or missing; check its status and finish setup',
  PLUGIN_DISCOVERY_FAILED:'plugin tool discovery failed; inspect the plugin status and its stderr log',
  PLUGIN_CALL_OUTCOME_UNCERTAIN:'plugin disconnected during a tool call; check external effects before any retry',
  PROCESS_ALREADY_EXITED:'the PID already completed; use read_process_output to inspect exit status',
  PROCESS_NOT_ACTIVE:'no active process has this PID; inspect list_sessions or get_job',
  PROCESS_INPUT_REJECTED:'stdin is unavailable or the process has exited; inspect the process before retrying',
  COMMAND_FAILED:'command returned a real nonzero exit; inspect stderr and exitCode, correct the command before retrying',
  HTTP_REQUEST_FAILED:'remote HTTP request failed; inspect httpStatus/stderr and verify endpoint, authentication or rate limits before retrying',
  SHELL_SYNTAX:'PowerShell or cmd syntax rejected before execution; use program+args or select the proper shell',
  CODE_SNAPSHOT_NOT_FILE:'read_code_file expects a file; inspect the parent using list_directory',
  CODE_SNAPSHOT_FAILED:'source snapshot could not be read; inspect file type and permissions with get_file_info',
  DIRECTORY_LIST_FAILED:'directory enumeration failed; verify the directory and reduce depth or page size',
  PROJECT_MAP_FAILED:'project file enumeration failed; check root and use scoped start_search or list_directory',
  PLUGIN_TOOL_REPORTED_ERROR:'the installed plugin returned its own error; inspect its response and verify effects before retrying',
  PLUGIN_TRANSPORT:'plugin tool transport failed; inspect the plugin status and external effects before retrying',
  PROCESS_INTERACTION_FAILED:'terminal interaction failed; inspect the live session and output before resending input',
  TIMEOUT:'tool timed out; inspect partial effects first, then use spawn_job with get_job/wait_jobs for future long builds; never replay uncertain writes',
  ENOENT:'requested file or path does not exist; verify the absolute path and parent directory',
  BUSY:'agent concurrency queue is full',
  RESULT_TOO_LARGE:'tool output exceeded the bounded transport response limit',
  CANCELLED:'tool was cancelled before completion',
};
export function failureReason(tool:string,code:string,diagnostic?:string):string {
  if(tool==='run_command' && code==='COMMAND_FAILED') {
    if(diagnostic==='DOCKER_DAEMON_UNAVAILABLE')return 'Docker engine unavailable; verify Docker Desktop/Engine and active context before retrying; agent does not start it automatically';
    if(diagnostic==='MODULE_RESOLUTION')return 'runtime module resolution failed; check cwd, installed dependencies and pnpm workspace links';
    if(diagnostic==='GIT_NOT_REPOSITORY')return 'Git command used a non-repository cwd; set cwd to a valid repository';
    if(diagnostic==='EXECUTABLE_NOT_FOUND')return 'command or executable unavailable; check PATH, shell and working directory';
    if(diagnostic==='SHELL_CHAIN_SYNTAX')return 'PowerShell 5.1 cannot parse && or ||; use cmd.exe for native chains';
  }
  if(code==='CODE_MODE_SCRIPT_FAILED'){
    if(diagnostic==='GUEST_MISSING_FIELD')return 'guest accessed missing or truncated result field; inspect structuredContent and result availability before access';
    if(diagnostic==='GUEST_WRONG_TYPE')return 'guest used an incompatible result shape; inspect exact tool reply type and parallel envelope';
    if(diagnostic==='GUEST_UNKNOWN_NAME')return 'guest referenced an undefined variable or unsupported name; inspect exact script and documented tools API';
    if(diagnostic==='GUEST_SYNTAX')return 'guest script syntax or quoting failed; correct script before retrying';
  }
  if(explanations[code])return explanations[code];
  if(tool==='start_search')return 'search failed; inspect its structured error and recovery guidance';
  if(tool==='read_code_file')return 'file read failed; inspect path, type, permissions and read_code_file recovery suggestions';
  if(tool==='list_directory')return 'directory listing failed; verify the root and reduce listing depth';
  if(tool==='project_map')return 'project mapping failed; check root and use a scoped list_directory or start_search';
  if(tool==='list_plugin_tools'||tool==='call_plugin_tool')return 'installed plugin operation failed; inspect plugin status and check effects before retrying';
  if(tool==='get_job'||tool==='run_parallel')return 'job operation failed; inspect the returned job IDs and structured error before repeating';
  if(tool==='interact_with_process')return 'process input may have failed; inspect session/output before resending';
  if(tool==='edit_block')return 'edit failed; check exact text, occurrence count and current SHA-256';
  return 'tool failed; inspect its structured error and recovery guidance';
}
export function failureLogPath(home=process.env.BRC_HOME??path.join(os.homedir(),'.brc')):string {
  return path.join(home,'logs','agent-failures.jsonl');
}
type Failure={tool:string;code:string;durationMs:number;callId:string;exitCode?:number|null;diagnostic?:string};
type SafeEntry={timestamp:string;tool:string;code:string;durationMs:number;callId:string;reason:string;exitCode?:number;diagnostic?:string};
function clean(v:string,limit=80):string {return v.replace(/[^\w.-]/g,'_').slice(0,limit);}
// Never write command lines, stderr or arbitrary model/tool-supplied diagnostics.
const SAFE_DIAGNOSTICS=new Set(['GIT_NOT_REPOSITORY','MODULE_RESOLUTION','EXECUTABLE_NOT_FOUND','SHELL_CHAIN_SYNTAX','NONZERO_EXIT','DOCKER_DAEMON_UNAVAILABLE','PROJECT_MANIFEST_MISSING','TYPECHECK_ERROR','SYNTAX_ERROR','GUEST_MISSING_FIELD','GUEST_WRONG_TYPE','GUEST_UNKNOWN_NAME','GUEST_SYNTAX','GUEST_OTHER']);
function safeDiagnostic(value:unknown):string|undefined {
  return typeof value==='string'&&SAFE_DIAGNOSTICS.has(value)?value:undefined;
}
function safeExitCode(value:unknown):number|undefined {
  return typeof value==='number'&&Number.isSafeInteger(value)&&Math.abs(value)<=2147483647?value:undefined;
}
function newEntry(event:Failure):SafeEntry {
  const exitCode=safeExitCode(event.exitCode);
  const diagnostic=safeDiagnostic(event.diagnostic);
  return {timestamp:new Date().toISOString(),tool:clean(event.tool),
    code:clean(event.code),durationMs:Math.max(0,Math.round(event.durationMs)),
    callId:clean(event.callId,16),reason:failureReason(event.tool,event.code,diagnostic),
    ...(exitCode!==undefined?{exitCode}:{}),...(diagnostic?{diagnostic}:{})};
}
function parseEntry(line:string):SafeEntry|null {
  try{
    const v=JSON.parse(line) as Partial<SafeEntry>;
    if(typeof v.tool!=='string'||typeof v.code!=='string')return null;
    return {timestamp:typeof v.timestamp==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v.timestamp)?
      v.timestamp.slice(0,30):new Date().toISOString(),
      tool:clean(v.tool),code:clean(v.code),
      durationMs:Number.isFinite(v.durationMs)?Math.max(0,Math.round(v.durationMs!)):0,
      callId:clean(typeof v.callId==='string'?v.callId:'',16),
      reason:failureReason(v.tool,v.code,safeDiagnostic(v.diagnostic)),
      ...(safeExitCode(v.exitCode)!==undefined?{exitCode:safeExitCode(v.exitCode)}:{}),
      ...(safeDiagnostic(v.diagnostic)?{diagnostic:safeDiagnostic(v.diagnostic)}:{})};
  }catch{return null;}
}
async function persistBatch(batch:Failure[]):Promise<void>{
  const file=failureLogPath();
  const folder=path.dirname(file);
  await fs.mkdir(folder,{recursive:true,mode:0o700});
  const dirStat=await fs.lstat(folder);
  if(!dirStat.isDirectory()||dirStat.isSymbolicLink())return;
  const old=await fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{
    if(e.code==='ENOENT')return null;
    throw e;
  });
  if(old&&(!old.isFile()||old.isSymbolicLink()))return;
  let entries:SafeEntry[]=[];
  if(old&&old.size<=MAX_EXISTING_FILE_BYTES){
    const text=await fs.readFile(file,'utf8');
    entries=text.split(/\r?\n/).filter(Boolean).slice(-MAX_FAILURE_LOG_ENTRIES)
      .map(parseEntry).filter((x):x is SafeEntry=>x!==null);
  }
  entries.push(...batch.slice(-MAX_FAILURE_LOG_ENTRIES).map(newEntry));
  entries=entries.slice(-MAX_FAILURE_LOG_ENTRIES);
  // Existing file is agent-owned and was checked for symlinks above.
  await fs.writeFile(file,entries.map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600,flag:'w'});
  await fs.chmod(file,0o600).catch(()=>{});
  // Remove the old backup created by pre-cap implementations; no copies remain.
  const previous=file+'.previous';
  const stat=await fs.lstat(previous).catch(()=>null);
  if(stat?.isFile()&&!stat.isSymbolicLink())await fs.unlink(previous).catch(()=>{});
}
function schedule():void{
  if(scheduled)return;
  scheduled=true;
  pending=pending.catch(()=>{}).then(async()=>{
    const batch=queued.splice(0);
    if(batch.length)await persistBatch(batch);
  }).catch(()=>{/* Failure logging must never interrupt tool execution. */})
    .finally(()=>{
      // Do not signal completion until the file operation has actually settled.
      scheduled=false;
      if(queued.length)schedule();
    });
}
export function recordToolFailure(event:Failure):void{
  if(process.env.BRC_ERROR_LOG!=='1')return;
  queued.push(event);
  if(queued.length>MAX_FAILURE_LOG_ENTRIES)
    queued=queued.slice(-MAX_FAILURE_LOG_ENTRIES);
  schedule();
}
export async function flushToolFailureLogs():Promise<void>{
  while(scheduled||queued.length)await pending;
}
