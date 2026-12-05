// Exercise retained implementation modules without exposing them through the MCP dispatcher.
import { randomUUID } from 'node:crypto';
import { callTool as callPublicTool } from '../../dist/dispatcher.js';
import { getCallContext, withCallContext } from '../../dist/context.js';
import * as core from '../../dist/core/handlers/index.js';
import { buildToolDefinitions } from '../../dist/core/tool-definitions.js';
import { validatePath } from '../../dist/core/tools/filesystem.js';
import { AgentError, failure } from '../../dist/runtime/errors.js';
import { assertHash, withFileLocks } from '../../dist/runtime/file-safety.js';
import { invalidateNavCaches } from '../../dist/runtime/nav-cache.js';
import { workerCoordinator } from '../../dist/runtime/worker-coordination.js';
import { AST_GREP_TOOL_HANDLERS, buildAstGrepToolDefinitions } from '../../dist/tools/ast-grep.js';
import { BRC_TOOL_HANDLERS, buildBrcToolDefinitions } from '../../dist/tools/brc-tools.js';
import { CODING_TOOL_HANDLERS, buildCodingToolDefinitions } from '../../dist/tools/coding-tools.js';
import { DEV_EXTRA_TOOL_HANDLERS, buildDevExtraToolDefinitions } from '../../dist/tools/dev-extras.js';
import { EDIT_TOOL_HANDLERS, buildEditToolDefinitions } from '../../dist/tools/edit-tools.js';
import { IMAGE_TOOL_HANDLERS, buildImageToolDefinitions } from '../../dist/tools/image-tools.js';
import { JOB_TOOL_HANDLERS, buildJobToolDefinitions } from '../../dist/tools/jobs.js';
import { OPS_TOOL_HANDLERS, buildOpsToolDefinitions, setBatchInvoker } from '../../dist/tools/ops-tools.js';
import { PLUGIN_TOOL_HANDLERS } from '../../dist/tools/plugin-tools.js';
import { SANDBOX_TOOL_HANDLERS, buildSandboxToolDefinitions } from '../../dist/tools/sandbox-tools.js';
import { WORKER_TOOL_HANDLERS, buildWorkerToolDefinitions } from '../../dist/tools/worker-tools.js';
import { WORKSPACE_TOOL_HANDLERS, buildWorkspaceToolDefinitions } from '../../dist/tools/workspace-batch.js';
import { buildCheckToolDefinitions, CHECK_TOOL_HANDLERS } from '../../dist/tools/check-tools.js';

const internalHandlers = {
    ...AST_GREP_TOOL_HANDLERS,
    ...BRC_TOOL_HANDLERS,
    ...CHECK_TOOL_HANDLERS,
    ...CODING_TOOL_HANDLERS,
    ...DEV_EXTRA_TOOL_HANDLERS,
    ...EDIT_TOOL_HANDLERS,
    ...IMAGE_TOOL_HANDLERS,
    ...JOB_TOOL_HANDLERS,
    ...OPS_TOOL_HANDLERS,
    ...PLUGIN_TOOL_HANDLERS,
    ...SANDBOX_TOOL_HANDLERS,
    ...WORKER_TOOL_HANDLERS,
    ...WORKSPACE_TOOL_HANDLERS,
    read_file: core.handleReadFile,
    write_file: core.handleWriteFile,
    list_directory: core.handleListDirectory,
    edit_block: core.handleEditBlock,
    start_search: core.handleStartSearch,
    get_more_search_results: core.handleGetMoreSearchResults,
    start_process: core.handleStartProcess,
};
const legacyFileWrites = new Set(['write_file', 'edit_block']);

export const listTools = () => [
    ...buildToolDefinitions(), ...buildAstGrepToolDefinitions(), ...buildBrcToolDefinitions(),
    ...buildCheckToolDefinitions(), ...buildCodingToolDefinitions(), ...buildDevExtraToolDefinitions(),
    ...buildEditToolDefinitions(), ...buildImageToolDefinitions(), ...buildJobToolDefinitions(),
    ...buildOpsToolDefinitions(), ...buildSandboxToolDefinitions(), ...buildWorkerToolDefinitions(),
    ...buildWorkspaceToolDefinitions(),
];

export async function callTool(name, args = {}) {
    if (name === 'run_command' || name === 'project_context' || !Object.hasOwn(internalHandlers, name)) {
        return callPublicTool(name, args);
    }
    const context = getCallContext();
    if (!context) {
        return withCallContext({ id: randomUUID(), client: null, remote: false }, () => callTool(name, args));
    }
    try {
        await workerCoordinator.guardFileMutation(name, args);
        const handler = internalHandlers[name];
        if (!legacyFileWrites.has(name)) return await handler(args);

        const file = args.file_path ?? args.path;
        if (typeof file !== 'string' || !file) return await handler(args);
        const target = await validatePath(file);
        return await withFileLocks([target], async () => {
            const hash = args.expected_sha256;
            if (hash === undefined) return handler(args);
            if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
                throw new AgentError('INVALID_ARGUMENT', 'expected_sha256 must be 64 hex characters.');
            }
            await assertHash(target, hash);
            return withCallContext({ ...context, writePrecondition: { path: target, sha256: hash } }, () => handler(args));
        });
    } catch (error) {
        return failure(error, context.id);
    } finally {
        if (legacyFileWrites.has(name) || name === 'workspace_batch') invalidateNavCaches();
    }
}

setBatchInvoker(callTool);
