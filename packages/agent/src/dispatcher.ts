/** Fixed direct tool registry. The relay and agent share one allowlist. */
import * as handlers from './core/handlers/index.js';
import {buildToolDefinitions,type ToolDefinition} from './core/tool-definitions.js';
import {BRC_TOOL_HANDLERS,buildBrcToolDefinitions} from './tools/brc-tools.js';
import {JOB_TOOL_HANDLERS,buildJobToolDefinitions,setJobToolExecutor} from './tools/jobs.js';
import {PLUGIN_TOOL_HANDLERS,buildPluginToolDefinitions} from './tools/plugin-tools.js';
import {AST_GREP_TOOL_HANDLERS,buildAstGrepToolDefinitions} from './tools/ast-grep.js';
import {CODING_TOOL_HANDLERS,buildCodingToolDefinitions} from './tools/coding-tools.js';
import {DEVELOPER_TOOL_HANDLERS,buildDeveloperToolDefinitions} from './tools/developer-tools.js';
import {nativeLimitConfig,nativeSetLimit} from './runtime/native-limits.js';
import {NATIVE_AGENT_TOOLS,NATIVE_TOOL_DESCRIPTIONS,documentNativeSchema,nativeToolIcon,type ToolResult} from 'brc-shared';
import {AgentError,failure} from './runtime/errors.js';
import {activity,activityAction} from './runtime/activity.js';
import {recordToolPerformance} from './runtime/agent-performance.js';
import {mymcpCallPreview,mymcpResultPreview} from './runtime/mymcp-console.js';
import {isTermuxRuntime,availableOnTermux} from './runtime/platform-capabilities.js';
import {getCallContext,withCallContext,checkCancelled} from './context.js';
import {randomUUID} from 'node:crypto';
type Args=Record<string,unknown>;
type Handler=(a:Args)=>Promise<unknown>;
const all=new Map<string,Handler>([
 ['get_config',nativeLimitConfig],['set_config_value',nativeSetLimit],
 ['read_file',handlers.handleReadFile],['read_multiple_files',handlers.handleReadMultipleFiles],
 ['write_file',handlers.handleWriteFile],['edit_block',handlers.handleEditBlock],
 ['create_directory',handlers.handleCreateDirectory],['list_directory',handlers.handleListDirectory],
 ['move_file',handlers.handleMoveFile],['get_file_info',handlers.handleGetFileInfo],
 ['start_process',handlers.handleStartProcess],['read_process_output',handlers.handleReadProcessOutput],
 ['interact_with_process',handlers.handleInteractWithProcess],['force_terminate',handlers.handleForceTerminate],
 ['list_sessions',()=>handlers.handleListSessions()],
 ['start_search',handlers.handleStartSearch],['get_more_search_results',handlers.handleGetMoreSearchResults],
 ['stop_search',handlers.handleStopSearch],
 ...Object.entries(BRC_TOOL_HANDLERS),...Object.entries(JOB_TOOL_HANDLERS),
 ...Object.entries(PLUGIN_TOOL_HANDLERS),...Object.entries(AST_GREP_TOOL_HANDLERS),
 ...Object.entries(CODING_TOOL_HANDLERS),...Object.entries(DEVELOPER_TOOL_HANDLERS)
]);
const tools=new Map([...all].filter(([n])=>NATIVE_AGENT_TOOLS.has(n)));
export const hasTool=(name:string)=>tools.has(name)&&(!isTermuxRuntime()||availableOnTermux(name));
export function listTools():ToolDefinition[]{
 const definitions=[...buildToolDefinitions(),...buildBrcToolDefinitions(),...buildJobToolDefinitions(),
 ...buildPluginToolDefinitions(),...buildAstGrepToolDefinitions(),...buildCodingToolDefinitions(),...buildDeveloperToolDefinitions()];
 const byName=new Map(definitions.map(t=>[t.name,t]));
 return [...NATIVE_AGENT_TOOLS].filter(hasTool).map(name=>{
  const t=byName.get(name);if(!t)throw Error('Missing fixed native definition: '+name);
  const schema=structuredClone(t.inputSchema) as Record<string,any>;
  const p=schema.properties??{};
  for(const k of ['expected_sha256','expected_sha256_by_file','append_id','lookupCallId','checks','retain_output','reuse_key','operationId'])delete p[k];
  if(p.files?.items?.properties)delete p.files.items.properties.expected_sha256;
  if(p.changes?.items?.properties)delete p.changes.items.properties.expected_sha256;
  if(p.reads?.items?.properties)delete p.reads.items.properties.known_sha256;
  if(name==='set_config_value'){
   schema.properties={key:{type:'string',enum:['fileReadLineLimit','fileWriteLineLimit']},value:{type:'integer',minimum:1,maximum:20000}};
   schema.required=['key','value'];schema.additionalProperties=false;
  }
  return {...t,description:NATIVE_TOOL_DESCRIPTIONS[name],inputSchema:documentNativeSchema(name,schema),annotations:{...t.annotations,title:nativeToolIcon(name)+' '+name.replaceAll('_',' ')}};
 });
}
export async function callTool(name:string,args:Args={}):Promise<ToolResult>{
 const parent=getCallContext();if(!parent)return withCallContext({id:randomUUID(),client:null,remote:false},()=>callTool(name,args));
 const started=performance.now(),action=activityAction(name,args);
 let out:ToolResult;
 try{
  checkCancelled();
  if(!hasTool(name))throw new AgentError('UNKNOWN_TOOL','Native tool unavailable: '+name);
  if(['write_file','edit_block'].includes(name)&&(args.expected_sha256!==undefined||args.append_id!==undefined))
   throw new AgentError('INVALID_ARGUMENT','Use exact text or explicit write mode. No hash or receipt arguments.');
  activity.tool('START',name,parent.id,undefined,undefined,action,undefined,mymcpCallPreview(name,args,parent.client,parent.remote,parent.specialist));
  out=await tools.get(name)!(args) as ToolResult;
 }catch(error){out=failure(error,parent.id);}
 const ms=Math.round(performance.now()-started),phase=out.isError?'ERROR':out.structuredContent?.pending===true?'PENDING':'OK';
 recordToolPerformance(name,ms,out,phase);
 activity.tool(phase,name,parent.id,ms,out.isError?'TOOL_FAILED':undefined,action,undefined,mymcpResultPreview(name,out,args));
 return {...out,_meta:{...out._meta,callId:parent.id,durationMs:ms,executionMode:'native-direct'}};
}
setJobToolExecutor(callTool);
