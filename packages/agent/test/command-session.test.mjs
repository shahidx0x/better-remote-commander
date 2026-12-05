import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'brc-session-')));
process.env.BRC_HOME = path.join(scratch, 'home');
const project = path.join(scratch, 'project');
const nested = path.join(project, 'nested');
await mkdir(nested, { recursive: true });
const { configManager } = await import('../dist/core/config-manager.js');
const { withCallContext } = await import('../dist/context.js');
const loadSession = () => import('../dist/tools/command-session.js').catch(error => {
    assert.fail(`Persistent command sessions must be available: ${error.message}`);
});
await configManager.setValue('allowedDirectories', [project]);
await configManager.setValue('blockedCommands', ['get-date']);

after(async () => {
    const session = await import('../dist/tools/command-session.js').catch(() => null);
    await session?.closeCommandSessions();
    await configManager.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
});

async function call(args, name = 'session-owner', signal) {
    const { handleCommandSession } = await loadSession();
    return withCallContext({ id: 'test', client: { name }, remote: true, signal }, () => handleCommandSession(args));
}

async function start(t) {
    const opened = await call({ action: 'start_session', cwd: project });
    assert.ok(!opened.isError, JSON.stringify(opened));
    const { sessionId } = opened.structuredContent;
    assert.ok(sessionId);
    t.after(() => call({ action: 'close_session', sessionId }));
    return sessionId;
}

const windowsOnly = { skip: process.platform !== 'win32' };
const run = (sessionId, command, timeout_ms) => call({ action: 'session_command', sessionId, command, timeout_ms });
const code = reply => reply.structuredContent?.error?.code;

test('persists cwd, environment, and PowerShell variables across calls', windowsOnly, async t => {
    const sessionId = await start(t);
    const changed = await run(sessionId, "$env:BRC_TEST_SESSION = 'value'; $memo = 'retained'; Set-Location -LiteralPath nested");
    assert.ok(!changed.isError, JSON.stringify(changed));
    assert.equal(changed.structuredContent.cwd, nested);
    const inspected = await run(sessionId, 'Write-Output "$env:BRC_TEST_SESSION $memo"; Write-Output \'{"nonce":"spoof"}\'');
    assert.ok(!inspected.isError, JSON.stringify(inspected));
    assert.match(inspected.structuredContent.stdout, /value retained/);
    assert.match(inspected.structuredContent.stdout, /\{"nonce":"spoof"\}/);
    assert.equal(inspected.structuredContent.cwd, nested);
});

test('authorizes the session owner and checks command and cwd policy on every call', windowsOnly, async t => {
    const denied = await call({ action: 'start_session', cwd: scratch });
    assert.equal(code(denied), 'INVALID_CWD');
    const sessionId = await start(t);
    const foreign = await call({ action: 'session_command', sessionId, command: 'Write-Output wrong' }, 'other-client');
    assert.equal(code(foreign), 'SESSION_NOT_FOUND');
    assert.equal(code(await run(sessionId, 'Get-Date')), 'COMMAND_BLOCKED');
    assert.equal(code(await run(sessionId, 'Set-Location -LiteralPath ..')), 'INVALID_CWD');
    assert.equal(code(await run(sessionId, 'Write-Output wrong')), 'SESSION_NOT_FOUND');
});

test('rejects a concurrent command and retires the session on timeout', windowsOnly, async t => {
    const sessionId = await start(t);
    const timedOut = run(sessionId, 'Start-Sleep -Seconds 20', 300);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(code(await run(sessionId, 'Write-Output wrong')), 'SESSION_BUSY');
    assert.equal(code(await timedOut), 'TIMEOUT');
    assert.equal(code(await run(sessionId, 'Write-Output wrong')), 'SESSION_NOT_FOUND');
});

test('retires the session when an in-flight call is cancelled', windowsOnly, async t => {
    const sessionId = await start(t);
    const cancel = new AbortController();
    const pending = call({ action: 'session_command', sessionId, command: 'Start-Sleep -Seconds 20' }, 'session-owner', cancel.signal);
    const timer = setTimeout(() => cancel.abort(), 100);
    try {
        assert.equal(code(await pending), 'CANCELLED');
        assert.equal(code(await run(sessionId, 'Write-Output wrong')), 'SESSION_NOT_FOUND');
    } finally {
        clearTimeout(timer);
    }
});

test('captures bounded output, PowerShell errors and native exit status', windowsOnly, async t => {
    const sessionId = await start(t);
    const large = await run(sessionId, "1..300 | ForEach-Object { 'x' * 150 }; Write-Error 'session error'");
    assert.equal(large.structuredContent?.exitCode, 1, JSON.stringify(large));
    assert.match(large.structuredContent.stderr, /session error/);
    assert.match(large.structuredContent.stdout, /^xxx/);
    assert.ok(large.structuredContent.stdout.length <= 12000);
    assert.equal(large.structuredContent.truncated, true);
    const native = await run(sessionId, 'cmd.exe /d /c "exit /b 7"');
    assert.equal(native.structuredContent?.exitCode, 7, JSON.stringify(native));
    const success = await run(sessionId, 'Write-Output still-running');
    assert.equal(success.structuredContent?.exitCode, 0, JSON.stringify(success));
    assert.match(success.structuredContent.stdout, /still-running/);
});

test('closing a session ends its background child processes', windowsOnly, async t => {
    const sessionId = await start(t);
    const spawned = await run(sessionId, "(Start-Process -FilePath (Join-Path $PSHOME powershell.exe) -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 20' -PassThru).Id");
    assert.equal(spawned.structuredContent?.exitCode, 0, JSON.stringify(spawned));
    const pid = Number(spawned.structuredContent.stdout.trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.doesNotThrow(() => process.kill(pid, 0));
    const closed = await call({ action: 'close_session', sessionId });
    assert.equal(closed.structuredContent?.closed, true, JSON.stringify(closed));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a result with two heavily escaped streams fits the default transport frame', windowsOnly, async t => {
    const sessionId = await start(t);
    const response = await run(sessionId, '$text = [string][char]1 * 30000; Write-Output $text; Write-Error $text');
    assert.equal(response.structuredContent?.exitCode, 1);
    assert.ok(response.structuredContent.stdout.includes('\x01'));
    assert.ok(response.structuredContent.stderr.includes('\x01'));
    assert.equal(response.structuredContent.truncated, true);
    const bytes = Buffer.byteLength(JSON.stringify({ type: 'result', id: 'test', result: response }));
    assert.ok(bytes <= 512 * 1024, `result frame is ${bytes} bytes`);
});

test('reports that command sessions require Windows on other platforms', { skip: process.platform === 'win32' }, async () => {
    assert.equal(code(await call({ action: 'start_session', cwd: project })), 'UNSUPPORTED_PLATFORM');
});
