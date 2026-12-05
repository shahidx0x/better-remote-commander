import assert from 'node:assert/strict';
import { mkdtemp, realpath, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'brc-direct-command-')));
const cwd = path.join(scratch, 'allowed cwd');
await mkdir(cwd);
process.env.BRC_HOME = path.join(scratch, 'config');
const { configManager } = await import('../dist/core/config-manager.js');
const { withCallContext } = await import('../dist/context.js');
const { boundedAgentFrame } = await import('../dist/transport/result-budget.js');
await configManager.setValue('allowedDirectories', [cwd]);
await configManager.setValue('blockedCommands', ['brc-test-blocked']);

after(async () => {
  await configManager.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
});

async function run(args) {
  const { handleDirectCommand } = await import('../dist/tools/direct-command.js');
  return handleDirectCommand({ cwd, program: process.execPath, ...args });
}

test('resolves a bare PATH executable and passes punctuation and spaces literally', async () => {
  const originalPath = process.env.PATH;
  process.env.PATH = `${path.dirname(process.execPath)}${path.delimiter}${originalPath ?? ''}`;
  try {
    const argv = ['two words', '', 'x"y', 'end\\', 'line\nbreak', '$(echo expanded); & < > %PATH%'];
    const output = await run({ program: 'node', argv: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '--', ...argv] });
    assert.ok(!output.isError);
    assert.deepEqual(JSON.parse(output.structuredContent.stdout), argv);
  } finally {
    process.env.PATH = originalPath;
  }
});

test('reports the actual exit status without automatically echoing argv', async () => {
  const output = await run({ argv: ['-e', "console.error('failure'); process.exit(7)", '--', 'a-private-argument'] });
  assert.equal(output.structuredContent.exitCode, 7);
  assert.equal(output.structuredContent.commandFailed, true);
  assert.equal(output.structuredContent.stderr.trim(), 'failure');
  assert.ok(!JSON.stringify(output).includes('a-private-argument'));
});

test('rejects a blocked argument before launching the program', async () => {
  const output = await run({ argv: ['-e', 'console.log("launched")', '--', 'brc-test-blocked'] });
  assert.equal(output.structuredContent.error.code, 'COMMAND_BLOCKED');
  assert.equal(output.structuredContent.commandExecuted, false);
});

test('rejects a cwd outside allowed directories', async () => {
  const output = await run({ cwd: scratch });
  assert.equal(output.structuredContent.error.code, 'INVALID_CWD');
  assert.equal(output.structuredContent.commandExecuted, false);
});

test('does not run a Windows command shim or implicitly interpret executable text', async () => {
  const script = path.join(cwd, process.platform === 'win32' ? 'test-shim.cmd' : 'test-shim');
  await writeFile(script, 'echo launched\n', { mode: 0o755 });
  const output = await run({ program: script });
  assert.equal(output.structuredContent.error.code, 'PROGRAM_START_FAILED');
  assert.equal(output.structuredContent.commandExecuted, false);
});

test('caps captured output and returns a truncation marker', async () => {
  const output = await run({ argv: ['-e', "console.log('a'.repeat(10000)); console.error('b'.repeat(10000))"], maxOutputChars: 1000 });
  assert.equal(output.structuredContent.outputTruncated, true);
  assert.ok(output.structuredContent.stdout.length <= 1000);
  assert.ok(output.structuredContent.stderr.length <= 1000);
});

test('fits both output streams into the configured result frame budget', async () => {
  const previousBudget = process.env.BRC_MAX_RESULT_BYTES;
  process.env.BRC_MAX_RESULT_BYTES = '65536';
  try {
    const output = await run({ argv: ['-e', "const text = '\\x00☀'.repeat(40000); process.stdout.write(text); process.stderr.write(text);"], maxOutputChars: 80000 });
    assert.ok(!output.isError);
    assert.equal(output.structuredContent.outputTruncated, true);
    assert.ok(output.structuredContent.stdout.startsWith('\x00☀'));
    assert.ok(output.structuredContent.stderr.startsWith('\x00☀'));
    assert.equal(boundedAgentFrame({ type: 'result', id: 'direct-large', result: output }).replaced, false);
  } finally {
    if (previousBudget === undefined) delete process.env.BRC_MAX_RESULT_BYTES;
    else process.env.BRC_MAX_RESULT_BYTES = previousBudget;
  }
});

test('reports a timed out direct process', async () => {
  const output = await run({ argv: ['-e', 'setInterval(() => {}, 1000)'], timeout_ms: 250 });
  assert.equal(output.structuredContent.error.code, 'TIMEOUT');
  assert.equal(output.structuredContent.timedOut, true);
});

test('uses the call cancellation signal for an in-flight direct process', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  try {
    const output = await withCallContext({ id: 'direct-cancel', client: null, remote: true, signal: controller.signal }, () =>
      run({ argv: ['-e', 'setInterval(() => {}, 1000)'], timeout_ms: 10000 }));
    assert.equal(output.structuredContent.error.code, 'CANCELLED');
    assert.equal(output.structuredContent.cancelled, true);
  } finally {
    clearTimeout(timer);
  }
});
