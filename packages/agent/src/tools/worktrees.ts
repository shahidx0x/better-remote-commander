import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ToolDefinition } from '../core/tool-definitions.js';
import type { ServerResult } from '../core/types.js';
import { validatePath } from '../core/tools/filesystem.js';
import { AgentError, result } from '../runtime/errors.js';
import { runProgram } from '../runtime/program-runner.js';
import { inside, rootPath } from '../runtime/workspace.js';

const absolutePath = z.string().min(1).max(4096).refine(value =>
    path.isAbsolute(value) && (process.platform !== 'win32' || path.parse(value).root.length > 1)
    && !/[\r\n\0]/.test(value), 'Use a fully qualified absolute path.');

const worktreeSchema = z.object({
    action: z.enum(['list', 'create']),
    path: absolutePath,
    destination: absolutePath.optional().describe('New worktree directory. Required for create.'),
    branch: z.string().min(1).max(250).regex(/^[^-@\s\0][^\s\0]*$/).optional()
        .describe('New branch name. Required for create.'),
    base: z.string().min(1).max(250).regex(/^[^-\s\0][^\s\0]*$/).optional()
        .describe('Git revision to resolve to a commit. Defaults to HEAD for create.'),
}).strict();

type Worktree = {
    path: string;
    head?: string;
    branch?: string;
    detached?: boolean;
    bare?: boolean;
    locked?: boolean;
    prunable?: boolean;
};

function parseWorktrees(output: string): Worktree[] {
    return output.split('\0\0').filter(Boolean).map(record => {
        const [directory, ...fields] = record.split('\0');
        const worktree: Worktree = { path: directory.slice('worktree '.length) };
        if (!directory.startsWith('worktree ') || !path.isAbsolute(worktree.path))
            throw new AgentError('GIT_WORKTREE_FAILED', 'Git returned an invalid worktree entry.');
        for (const field of fields) {
            if (field.startsWith('HEAD ')) worktree.head = field.slice('HEAD '.length);
            if (field.startsWith('branch refs/heads/')) worktree.branch = field.slice('branch refs/heads/'.length);
            if (field === 'detached') worktree.detached = true;
            if (field === 'bare') worktree.bare = true;
            if (/^locked(?: |$)/.test(field)) worktree.locked = true;
            if (/^prunable(?: |$)/.test(field)) worktree.prunable = true;
        }
        return worktree;
    });
}

function unavailable(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function newDestination(destination: string): Promise<string> {
    const canonical = await validatePath(destination);
    for (const candidate of new Set([path.resolve(destination), canonical])) {
        const existing = await fs.lstat(candidate).catch(error => {
            if (unavailable(error)) return null;
            throw error;
        });
        if (existing) throw new AgentError('WORKTREE_DESTINATION_EXISTS', 'Choose a new, unused destination directory.');
    }
    // Walk missing parents to reject dangling links instead of treating them as new folders.
    let parent = path.dirname(canonical);
    while (true) {
        const info = await fs.lstat(parent).catch(error => {
            if (unavailable(error)) return null;
            throw error;
        });
        if (info?.isDirectory()) break;
        if (info || parent === path.dirname(parent)) throw new AgentError('WORKTREE_DESTINATION_INVALID', 'The worktree destination must have a directory ancestor.');
        parent = path.dirname(parent);
    }
    return canonical;
}

function gitEnvironment(): NodeJS.ProcessEnv {
    const env = Object.fromEntries(Object.keys(process.env)
        .filter(key => /^GIT_/i.test(key))
        .map(key => [key, undefined]));
    return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' };
}

async function git(repo: string, args: string[], options: { noMatch?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    const response = await runProgram('git', [
        '--no-pager',
        '-c', 'core.fsmonitor=false',
        '-c', 'core.hooksPath=/dev/null',
        ...args,
    ], repo, 60000, { env: { ...gitEnvironment(), ...options.env }, maxOutputChars: 500000 });
    const detail = response.structuredContent;
    if (detail?.cancelled) throw new AgentError('CANCELLED', 'Git was cancelled. List worktrees before retrying creation.');
    if (detail?.timedOut) throw new AgentError('TIMEOUT', 'Git timed out. List worktrees before retrying creation.');
    if (detail?.truncated) throw new AgentError('GIT_OUTPUT_LIMIT', 'Git exceeded the worktree tool output limit.');
    if (options.noMatch && detail?.exitCode === 1 && !detail.stderr) return '';
    if (response.isError)
        throw new AgentError('GIT_WORKTREE_FAILED', String(detail?.stderr || 'Git could not complete the worktree operation.').trim().slice(0, 1000));
    return String(detail?.stdout ?? '');
}

async function checkoutEnvironment(repo: string): Promise<NodeJS.ProcessEnv> {
    // Checkout can run local filter programs. Clear configured smudge and process filters for this command.
    const output = await git(repo, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(smudge|process|required)$'], { noMatch: true });
    const filters = [...new Set(output.split('\0').filter(Boolean))];
    if (filters.length > 40) throw new AgentError('GIT_CONFIG_LIMIT', 'Too many checkout filter settings.');
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(filters.length) };
    for (const [index, key] of filters.entries()) {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = key.endsWith('.required') ? 'false' : '';
    }
    return env;
}

export async function handleWorktrees(raw: unknown): Promise<ServerResult> {
    const args = worktreeSchema.parse(raw);
    const repo = await rootPath(args.path);
    const metadata = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).replace(/\r?\n$/, '').split(/\r?\n/);
    if (metadata.length !== 2 || !metadata.every(p => path.isAbsolute(p)))
        throw new AgentError('GIT_WORKTREE_FAILED', 'Git did not report absolute repository metadata paths.');
    const gitDirectories = await Promise.all(metadata.map(rootPath));
    const worktrees = parseWorktrees(await git(repo, ['worktree', 'list', '--porcelain', '-z']));

    if (args.action === 'list') {
        const visible: Worktree[] = [];
        for (const item of worktrees) {
            try {
                visible.push({ ...item, path: await validatePath(item.path) });
            } catch {
                // Worktrees can already exist outside the agent's allowed directories.
            }
        }
        return result({ path: repo, worktrees: visible }) as unknown as ServerResult;
    }

    if (!args.destination || !args.branch)
        throw new AgentError('INVALID_ARGUMENT', 'Provide both destination and branch to create a worktree.');
    const destination = await newDestination(args.destination);
    const checkoutPaths = [repo, ...gitDirectories, ...worktrees.map(item => item.path)];
    if (checkoutPaths.some(directory => inside(directory, destination) || inside(destination, directory)))
        throw new AgentError('WORKTREE_DESTINATION_OVERLAP', 'Choose a destination outside existing worktrees and Git metadata.');
    await git(repo, ['check-ref-format', '--branch', args.branch]);
    const base = args.base ?? 'HEAD';
    const head = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`])).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head))
        throw new AgentError('GIT_WORKTREE_FAILED', 'The base did not resolve to a Git commit.');
    const env = await checkoutEnvironment(repo);
    await git(repo, ['worktree', 'add', '-b', args.branch, '--', destination, head], { env });
    return result({ path: repo, worktree: { path: destination, branch: args.branch, head }, base }) as unknown as ServerResult;
}

export function buildWorktreeToolDefinition(): ToolDefinition {
    return {
        name: 'worktrees',
        description: 'List Git worktrees for an absolute repository path, or create an isolated checkout in a new allowed destination on a new branch from an optional base revision (default HEAD).',
        inputSchema: zodToJsonSchema(worktreeSchema),
        annotations: { title: 'Git Worktrees', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    };
}
