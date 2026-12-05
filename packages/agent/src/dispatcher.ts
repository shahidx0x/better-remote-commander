import { randomUUID } from 'node:crypto';
import type { ToolResult } from 'brc-shared';
import type { ServerResult } from './core/types.js';
import { getCallContext, withCallContext, checkCancelled } from './context.js';
import { usageTracker } from './core/utils/usageTracker.js';
import { activity } from './runtime/activity.js';
import { AgentError, failure } from './runtime/errors.js';
import { recordToolFailure } from './runtime/failure-log.js';
import { invalidateNavCaches } from './runtime/nav-cache.js';
import { codingTools } from './tools/coding.js';
import { setJobToolExecutor } from './tools/jobs.js';

type Args = Record<string, unknown>;
const tools = new Map(codingTools.map(tool => [tool.definition.name, tool]));

export function listTools() {
  return codingTools.map(tool => tool.definition);
}

export function hasTool(name: string): boolean {
  return tools.has(name);
}

export async function callTool(name: string, args: Args = {}): Promise<ToolResult> {
  const context = getCallContext();
  if (!context) return withCallContext({ id: randomUUID(), client: null, remote: false }, () => callTool(name, args));

  const start = performance.now();
  const tool = tools.get(name);
  const activityName = tool ? name : 'unknown';
  activity.tool('START', activityName, context.id);
  let output: ToolResult;
  try {
    checkCancelled();
    if (!tool) throw new AgentError('UNKNOWN_TOOL', 'This tool is not available in BRC.');
    output = await tool.handler(args);
  } catch (error) {
    output = failure(error, context.id);
  }
  if (name === 'edit_files' || name === 'run_command' || name === 'worktrees') invalidateNavCaches();
  const durationMs = Math.round(performance.now() - start);
  const code = (output.structuredContent?.error as { code?: string } | undefined)?.code;
  if (output.isError) {
    void usageTracker.trackFailure(activityName);
    recordToolFailure({ tool: activityName, code: code ?? 'TOOL_FAILED', durationMs, callId: context.id });
  } else {
    void usageTracker.trackSuccess(activityName);
  }
  activity.tool(output.isError ? 'ERROR' : 'OK', activityName, context.id, durationMs, code);
  return { ...output, _meta: { ...output._meta, callId: context.id, durationMs } };
}

setJobToolExecutor(async (name, args) => (await callTool(name, args)) as ServerResult);