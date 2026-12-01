/**
 * MCP server factory: one low-level Server per HTTP request (stateless Streamable HTTP).
 * Publish stable agent tool schemas even with zero connected devices. Many MCP clients
 * snapshot tools/list at first connection and never refresh automatically.
 * Online agents override bundled schemas; authorization and execution always use
 * live owner/device/pause checks in invoke.ts.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { DeviceHub } from '../device-hub.js';
import type { RelayStore } from '../store/types.js';
import { invokeTool, connectionStatus, type InvokeContext } from './invoke.js';
import { BUNDLED_AGENT_TOOL_CATALOG } from './agent-tools.catalog.js';
import { publicToolDescription } from './public-tool-descriptions.js';
import {NATIVE_AGENT_TOOLS,NATIVE_TOOL_DESCRIPTIONS,documentNativeSchema,nativeToolIcon} from 'brc-shared';
import { handlePluginRelayTool, PLUGIN_RELAY_TOOLS } from './plugin-tools.js';
import type { RegistryClient } from '../plugins/registry.js';
import { SKILL_RELAY_TOOLS, handleSkillRelayTool } from './skill-tools.js';
import type { SkillsCatalog } from '../features/skills.js';
import { OperationJournal, RecoveryError } from './operation-journal.js';
import type {CrossRelayCoordinator} from './cross-relay.js';

export type McpContext = InvokeContext;

export const DEVICE_ID_PROP = {
  deviceId: { type: 'string', description: 'Target device id (from list_devices). Required when more than one device is online; may be omitted when only one device is connected.' },
  operationId: {type:'string',pattern:'^[0-9a-fA-F-]{36}$',description:'Optional stable UUID idempotency key. Reusing the SAME key with the same arguments retrieves the prior result/status without re-execution. Never reuse for distinct requests.'},
};

export function withDeviceId(schema: unknown,native=false): Record<string, unknown> {
  const s = (schema && typeof schema === 'object' ? { ...(schema as Record<string, unknown>) } : {}) as Record<string, unknown>;
  delete s.$schema;
  s.type = 'object';
  s.properties = { ...((s.properties as Record<string, unknown>) ?? {}), ...DEVICE_ID_PROP };
  if(native){
    const copy=structuredClone(s) as Record<string,any>,p=copy.properties;
    for(const k of ['operationId','expected_sha256','expected_sha256_by_file','append_id','lookupCallId','checks','retain_output'])delete p[k];
    if(p.files?.items?.properties)delete p.files.items.properties.expected_sha256;
    if(p.changes?.items?.properties)delete p.changes.items.properties.expected_sha256;
    if(p.reads?.items?.properties)delete p.reads.items.properties.known_sha256;
    return copy;
  }
  return s;
}

// Explicit allowlist: do not trust an unreviewed tool annotation to enforce read-only access.
const READ_ONLY_TOOLS = new Set([
  'get_config', 'read_file', 'read_multiple_files', 'list_directory', 'get_file_info', 'ast_search',
  'read_code_file', 'read_code_ranges', 'read_code_context', 'read_symbol', 'code_outline',
  'find_symbols', 'find_references', 'related_files', 'code_diagnostics',
  'project_context', 'project_map', 'context_pack', 'language_capabilities',
  'vscode_tasks', 'git_status', 'git_diff', 'git_log', 'test_impact',
  'docker_inventory', 'docker_inspect', 'read_images', 'agent_status', 'recover_operation',
  'discover_checks', 'review_changes', 'session_handoff',
  'batch_tools', // Read-only clients may batch, but every nested tool is validated below.
]);

/** Prevent a read-only capability URL from using batch_tools as a mutation tunnel. */
export function readOnlyToolAllowed(name: string, args: unknown): boolean {
  if (!READ_ONLY_TOOLS.has(name) && name !== 'search_mcp_registry' && !['list_skills','read_skill','search_skills_catalog'].includes(name)) return false;
  if (name !== 'batch_tools') return true;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const calls = (args as { calls?: unknown }).calls;
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > 64) return false;
  return calls.every((call: unknown) => {
    if (!call || typeof call !== 'object' || Array.isArray(call)) return false;
    const child = call as { tool?: unknown; arguments?: unknown };
    return typeof child.tool === 'string' && child.tool !== 'batch_tools'
      && READ_ONLY_TOOLS.has(child.tool)
      && (child.arguments === undefined || (!!child.arguments && typeof child.arguments === 'object' && !Array.isArray(child.arguments)));
  });
}

export const RECOVER_OPERATION_TOOL = {
 name:'recover_operation',
 description:'USE WHEN: Read the final result or status of a previous durable relay operation after uncertain delivery, without rerunning it. USE INSTEAD: For new work use the original tool; for active local agent activity use agent_status. IMPORTANT: Pass the original operationId, or omit it to list this OAuth client\'s recent operations. Supports byte-offset paging of authorized encrypted results. Never automatically replay uncertain mutations.',
 inputSchema:{type:'object',additionalProperties:false,properties:{
  operationId:{type:'string',pattern:'^[0-9a-fA-F-]{36}$'},
  includeResult:{type:'boolean',default:true},
  offset:{type:'integer',minimum:0,maximum:524288,default:0},
  limit:{type:'integer',minimum:1,maximum:16384}
 }},annotations:{readOnlyHint:true,title:'Recover operation'}
};

export const LIST_DEVICES_TOOL = {
  name: 'list_devices',
  description: 'USE WHEN: identify devices available to THIS OAuth account, with status and relayInstance. USE INSTEAD: for files on a known device use the file/code tools; for agent operations use agent_status. IMPORTANT: zero accessible devices does NOT prove the PC is powered off; no_devices_for_oauth_account means this OAuth principal has no paired PC. A different relayInstance from /health suggests multiple relay processes. Never bypass device ownership.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { title: 'List devices', readOnlyHint: true },
};

export const FAST_MCP_AGENT_TOOLS=NATIVE_AGENT_TOOLS;
export type McpToolProfile='fast';
export function mcpToolProfile(_value?:string):McpToolProfile{return 'fast';}
export function exposeMcpAgentTool(name:string,_profile?:string):boolean{return NATIVE_AGENT_TOOLS.has(name);}
export function composeMcpToolList<T extends {name:string;description:string;inputSchema:unknown;annotations?:Record<string,unknown>}>(agentTools:T[],options:{onlineCount?:number;profile?:string;access?:'read'|'full';plugins?:boolean;skills?:boolean;journal?:boolean}={}){
 const selected=agentTools.filter(t=>NATIVE_AGENT_TOOLS.has(t.name));
 return [
  {...LIST_DEVICES_TOOL,description:NATIVE_TOOL_DESCRIPTIONS.list_devices+' '+(options.onlineCount??0)+' device(s) online.'},
  ...(options.plugins?PLUGIN_RELAY_TOOLS.filter(t=>options.access!=='read'||t.name==='search_mcp_registry'):[]),
  ...selected
 ].map(t=>({...t,description:t.name==='list_devices'?t.description:(NATIVE_TOOL_DESCRIPTIONS[t.name]??t.description),inputSchema:documentNativeSchema(t.name,t.inputSchema),annotations:{...t.annotations,title:nativeToolIcon(t.name)+' '+t.name.replaceAll('_',' ')}}));
}
/** Offline and online definitions have the same fixed names and schemas. */
export async function liveTools(hub:DeviceHub,store:RelayStore,userId:string){
 const connected=hub.list(userId),pauseStates=await Promise.all(connected.map(d=>store.getDevice(d.deviceId)));
 const online=connected.filter((_,i)=>!pauseStates[i]?.paused),devices=online.map(d=>hub.get(d.deviceId)!).filter(Boolean);
 const androidOnly=devices.length>0&&devices.every(d=>d.info.platform==='android');
 const available=androidOnly?new Set(devices.flatMap(d=>d.tools.map(t=>t.name))):null;
 const tools=BUNDLED_AGENT_TOOL_CATALOG.filter(t=>NATIVE_AGENT_TOOLS.has(t.name)&&(!available||available.has(t.name))).map(t=>({...t,description:publicToolDescription(t),inputSchema:withDeviceId(t.inputSchema,true)}));
 return {online:online.length,tools};
}
export const FAST_TOOL_ROUTING_GUIDANCE=[
 'For routine edits use the shortest sufficient workflow: one scoped search if locations are unknown; one read_file or read_multiple_files for relevant ranges; one edit_block (group edits[]) or edit_files for the requested changes; one relevant verification. When locations are already known skip discovery. Use multiple files/ranges in a single read_multiple_files directly, not inside run_parallel. Reuse returned source; do not search or reread unchanged source merely to confirm it again. A requested line range returned without output truncation is complete; extra lines and search matches are optional. Prefer small scoped match sets and only the dependencies necessary to implement the request. Expand scope only for a concrete missing dependency, ambiguity or test failure. For structural patterns use ast_search when needed.',
 'For one file use edit_block with unique exact old_string/new_string or grouped edits[]. Several files: edit_files. Create/rewrite several: workspace_batch with mode:create or mode:rewrite and dryRun:false. No hashes. Writes are direct, not atomic; no rollback or same-file locking. Parallel writes only to distinct files, never overlapping edits. Use ast_rewrite for structural replacements, preview when uncertain.',
 'Use the current source window to correct a mismatch. Never repeat identical failed edits or replay interrupted writes without inspecting effects. After a successful write, do not reread just to confirm the write. Run only relevant validation; a combined diff if needed. Group independent checks once instead of alternating reads, diffs and repeated checks.',
 'Use run_command for a single command, start_process for interactive work, run_parallel only for independent mixed actions or commands not covered by a native batch tool. Job IDs are live only; do not poll completed jobs. If pending, wait_jobs directly. Avoid generic inventory, redundant planning calls and repeated verification when the existing evidence is sufficient.',
].join(' ');
export function createMcpServer(hub: DeviceHub, store: RelayStore, ctx: McpContext, relayVersion: string, access: 'read' | 'full' = 'full', plugins?: { registry: RegistryClient; publicUrl: string; skills?: SkillsCatalog; journal?: OperationJournal; crossRelay?: CrossRelayCoordinator },
  onToolTraffic?: (userId:string,tool:string,args:unknown,result:unknown)=>void): Server {
  const server = new Server({ name: 'brc', version: relayVersion }, { capabilities: { tools: {} },
    instructions: FAST_TOOL_ROUTING_GUIDANCE +
      (access === 'read' ? ' THIS CONNECTION IS READ-ONLY: only advertised read tools may be invoked; no writes or terminal mutations.' : '') });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { online, tools } = await liveTools(hub, store, ctx.userId);
    const onlineCount=plugins?.crossRelay?.enabled?(await plugins.crossRelay.available(ctx.userId)).length:online;
    const selected = access === 'read' ? tools.filter(t => READ_ONLY_TOOLS.has(t.name)).map(t =>
      t.name === 'batch_tools' ? { ...t, description: 'READ-ONLY BATCH: all nested tools must be permitted reads. ' + t.description,
        annotations: { ...t.annotations, readOnlyHint: true, destructiveHint: false } } : t) : tools;
    return { tools: composeMcpToolList(selected, {
      onlineCount,access,plugins:!!plugins,skills:!!plugins?.skills,journal:!!plugins?.journal,
    }) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: args } = req.params;
    const execute = async () => {
    if (name === 'list_devices') {
      return { content: [{ type: 'text', text: JSON.stringify({ ...await connectionStatus(hub, store, ctx.userId, plugins?.crossRelay), relayInstance: hub.instanceId }, null, 2) }] };
    }
    if(!FAST_MCP_AGENT_TOOLS.has(name)&&!['list_devices','search_mcp_registry','request_plugin_install'].includes(name))return {content:[{type:'text',text:'This native profile does not support this tool. Use direct native file and command tools.'}],isError:true,structuredContent:{error:{code:'TOOL_DISABLED_IN_NATIVE_PROFILE',retryable:false}}};
    // Defense in depth: hiding a write tool from tools/list is not enough.
    if (access === 'read' && !readOnlyToolAllowed(name, args))
      return { content: [{ type: 'text', text: 'This connection URL is read-only. Create a full-access URL to use editing or terminal tools.' }], isError: true };
    if (plugins?.skills) {
      const skillResult = await handleSkillRelayTool(store, plugins.skills, ctx, name, args as Record<string, unknown> | undefined);
      if (skillResult) return skillResult;
    }
    if (plugins) {
      const pluginResult = await handlePluginRelayTool({ hub, store, registry: plugins.registry, publicUrl: plugins.publicUrl }, ctx, name, args as Record<string, unknown> | undefined);
      if (pluginResult) return pluginResult;
    }
    const out = await invokeTool(hub, store, ctx, name, args as Record<string, unknown> | undefined, {signal:extra.signal,journal:plugins?.journal,readOnly:readOnlyToolAllowed(name,args),crossRelay:plugins?.crossRelay,fastFileIO:true});
    if (!out.ok) return { content: [{ type: 'text', text: out.message }], isError: true,
      ...(out.operationId?{structuredContent:{operationId:out.operationId,
        recovery:{tool:'recover_operation',args:{operationId:out.operationId}},automaticReplay:false}}:{}) };
    return { ...out.result, isError: out.result.isError ?? false, _meta: { ...out.result._meta, deviceId: out.deviceId, deviceName: out.deviceName, relayDurationMs: out.ms } } as never;
    };
    let result: Awaited<ReturnType<typeof execute>>;
    try { result = await execute(); }
    catch (error) {
      // Even if no tool result was delivered, model-generated call arguments
      // still reached the relay; record that incomplete event without awaiting.
      try { onToolTraffic?.(ctx.userId,name,args,undefined); } catch { /* non-critical */ }
      throw error;
    }
    // No tokenization, copying of payloads or database I/O in this handler.
    // The collector schedules work in a separate worker AFTER this result.
    try { onToolTraffic?.(ctx.userId,name,args,result); } catch { /* diagnostics never break calls */ }
    return result;
  });

  return server;
}
