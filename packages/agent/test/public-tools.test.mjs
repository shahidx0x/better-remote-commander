import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'brc-public-tools-'));
process.env.BRC_HOME = path.join(root, 'agent-home');
const { callTool, hasTool, listTools } = await import('../dist/dispatcher.js');
const { configManager } = await import('../dist/core/config-manager.js');
await configManager.setValue('allowedDirectories', [root]);
after(async () => {
    await configManager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

const deviceTools = [
    'project_context', 'search', 'read_files', 'edit_files', 'git',
    'run_command', 'jobs', 'checks', 'worktrees',
];

test('agent advertises only the nine device tools', () => {
    assert.deepEqual(listTools().map(({ name }) => name).sort(), [...deviceTools].sort());
    for (const name of deviceTools) assert.equal(hasTool(name), true, name);
});

test('agent refuses removed tool names at the dispatch boundary', async () => {
    for (const name of ['read_file', 'git_status', 'spawn_job', 'run_check', 'batch_tools', 'call_plugin_tool']) {
        assert.equal(hasTool(name), false, name);
        const result = await callTool(name, {});
        assert.equal(result.isError, true, name);
        assert.equal(result.structuredContent?.error?.code, 'UNKNOWN_TOOL', name);
    }
});

test('read_files provides the full-file hash for a verified edit', async () => {
    const name = 'notes.txt';
    const file = path.join(root, name);
    const original = 'one\ntwo\nthree\n';
    await writeFile(file, original);

    const read = await callTool('read_files', { path: root, files: [{ path: name, offset: 1, length: 1 }] });
    assert.ok(!read.isError, JSON.stringify(read));
    const { sha256: hash, text } = read.structuredContent.files[0];
    assert.equal(text, 'two');
    assert.equal(hash, createHash('sha256').update(original).digest('hex'));

    const change = { path: root, dryRun: false, changes: [{ path: name, expected_sha256: hash, edits: [{ old_string: 'two', new_string: 'updated' }] }] };
    const edit = await callTool('edit_files', change);
    assert.ok(!edit.isError, JSON.stringify(edit));
    assert.equal(await readFile(file, 'utf8'), 'one\nupdated\nthree\n');

    const stale = await callTool('edit_files', change);
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent?.error?.code, 'FILE_CONFLICT');
    assert.equal(await readFile(file, 'utf8'), 'one\nupdated\nthree\n');
});

test('public search finds text and filenames through one tool', async () => {
    await writeFile(path.join(root, 'search-fixture.txt'), 'unique-brc-needle here\n');
    for (const [action, query] of [['text', 'unique-brc-needle'], ['files', 'search-fixture.txt']]) {
        const found = await callTool('search', { action, path: root, query });
        assert.ok(!found.isError, JSON.stringify(found));
        assert.match(found.content.map(item => item.text).join('\n'), /search-fixture\.txt/);
    }
});

test('public background jobs reject legacy steps before creating work', async () => {
    const rejected = await callTool('jobs', { action: 'start', steps: [{ tool: 'start_process', args: {} }] });
    assert.equal(rejected.structuredContent.error.code, 'UNKNOWN_TOOL');
});

test('public run_command passes an executable its literal argument vector', async t => {
    const values = ['two words', '', 'double"quote', 'trailing\\', '& | $env:PATH %PATH%'];
    const started = performance.now();
    const result = await callTool('run_command', {
        cwd: root,
        program: process.execPath,
        argv: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...values],
        timeout_ms: 10_000,
    });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(result.structuredContent.exitCode, 0);
    assert.deepEqual(JSON.parse(result.structuredContent.stdout), values);
    t.diagnostic(`Direct executable call took ${Math.round(performance.now() - started)} ms`);
});

test('public run_command preserves PowerShell state until the session closes', { skip: process.platform !== 'win32' }, async t => {
    const child = path.join(root, 'session cwd');
    await mkdir(child);

    const baselineStart = performance.now();
    const baseline = await callTool('run_command', {
        cwd: root, shell: 'powershell.exe', command: 'Write-Output "standalone PowerShell"',
    });
    assert.ok(!baseline.isError, JSON.stringify(baseline));
    assert.equal(baseline.structuredContent.exitCode, 0);
    t.diagnostic(`Standalone PowerShell call took ${Math.round(performance.now() - baselineStart)} ms`);

    const session = await callTool('run_command', { action: 'start_session', cwd: root });
    assert.ok(!session.isError, JSON.stringify(session));
    const { sessionId } = session.structuredContent;
    assert.ok(sessionId, JSON.stringify(session));

    try {
        const setup = await callTool('run_command', {
            action: 'session_command', sessionId, timeout_ms: 10_000,
            command: '$brcValue = "kept between calls"; Set-Location -LiteralPath "session cwd"',
        });
        assert.ok(!setup.isError, JSON.stringify(setup));
        assert.equal(setup.structuredContent.exitCode, 0);

        const warmStart = performance.now();
        const read = await callTool('run_command', {
            action: 'session_command', sessionId, timeout_ms: 10_000,
            command: 'Write-Output $brcValue; Write-Output (Get-Location).Path',
        });
        assert.ok(!read.isError, JSON.stringify(read));
        assert.equal(read.structuredContent.exitCode, 0);
        const output = read.structuredContent.stdout;
        assert.match(output, /kept between calls/);
        assert.ok(output.includes(child), output);
        t.diagnostic(`Warm PowerShell session call took ${Math.round(performance.now() - warmStart)} ms`);
    } finally {
        const closed = await callTool('run_command', { action: 'close_session', sessionId });
        assert.ok(!closed.isError, JSON.stringify(closed));
    }
    const closed = await callTool('run_command', { action: 'session_command', sessionId, command: 'Write-Output "closed"' });
    assert.equal(closed.isError, true, JSON.stringify(closed));
});

test('background jobs fail when a direct executable exits nonzero', async () => {
    const start = await callTool('jobs', {
        action: 'start',
        steps: [{ tool: 'run_command', args: { program: process.execPath, argv: ['-e', 'process.exit(7)'], cwd: root } }],
    });
    assert.notEqual(start.isError, true);
    const job = await callTool('jobs', { action: 'wait', ids: [start.structuredContent.id], timeout_ms: 10000 });
    assert.match(job.content.map(item => item.text).join('\n'), /FAILED/);
});