/** Execute an explicitly requested toolchain command without a shell or argument interpolation. */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { validatePath } from '../core/tools/filesystem.js';
import { commandManager } from '../core/command-manager.js';
import { checkCancelled, getCallContext } from '../context.js';
import { maxResultFrameBytes } from '../transport/result-budget.js';
import { AgentError, result } from './errors.js';

function directResult(data: Record<string, unknown> & { stdout: string; stderr: string }, isError: boolean) {
    // Reserve space for the transport envelope and metadata the dispatcher adds.
    const budget = maxResultFrameBytes() - 4096;
    const fits = (response: ReturnType<typeof result>) => Buffer.byteLength(JSON.stringify(response)) <= budget;
    const full = result(data, isError);
    if (fits(full)) return full;

    let low = 0;
    let high = Math.max(data.stdout.length, data.stderr.length);
    let bounded = result({ ...data, stdout: '', stderr: '', outputTruncated: true }, isError);
    while (low < high) {
        const chars = Math.ceil((low + high) / 2);
        const clipped = result({ ...data, stdout: data.stdout.slice(0, chars), stderr: data.stderr.slice(0, chars), outputTruncated: true }, isError);
        if (fits(clipped)) {
            low = chars;
            bounded = clipped;
        } else {
            high = chars - 1;
        }
    }
    return bounded;
}

export async function runProgram(program: string, args: string[], cwd: string, timeoutMs = 60000, options: { maxOutputChars?: number; env?: NodeJS.ProcessEnv; mode?: 'direct' } = {}) {
    checkCancelled();
    cwd = await validatePath(cwd);
    if (!program || /[\r\n\0]/.test(program) || args.length > 100 || args.some(a => a.includes('\0')))
        throw new AgentError('INVALID_PROGRAM', 'Invalid executable or argument list.');
    if (!await commandManager.validateCommand(program))
        throw new AgentError('COMMAND_DENIED', 'Toolchain executable is blocked by agent policy.');
    const direct = options.mode === 'direct';
    const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, ...(direct ? {} : { CARGO_NET_OFFLINE: 'true', GOPROXY: 'off', GOSUMDB: 'off', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1', DOTNET_NOLOGO: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' }) };
    delete env.NODE_TEST_CONTEXT;
    if (direct) delete env.NODE_TEST_REPORTER;
    checkCancelled();
    const signal = getCallContext()?.signal, started = Date.now();
    const outputLimit = Math.min(500000, Math.max(direct ? 1000 : 2000, options.maxOutputChars ?? 20000));
    return new Promise<ReturnType<typeof result>>((resolve) => {
        let stdout = '', stderr = '', truncated = false, timedOut = false, cancelled = false, done = false, fallback: NodeJS.Timeout | undefined;
        const child = spawn(program, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], shell: false });
        const capture = (old: string, chunk: string) => { const s = old + chunk; if (s.length > outputLimit) {
            truncated = true;
            if (direct) return s.slice(0, outputLimit);
            return s.slice(0, Math.floor(outputLimit * .25)) + '\n[output truncated]\n' + s.slice(-Math.floor(outputLimit * .7));
        } return s; };
        const finish = (exitCode: number | null, error?: string, exitSignal?: NodeJS.Signals | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(fallback);
            signal?.removeEventListener('abort', abort);
            const output = { exitCode, stdout, stderr, durationMs: Date.now() - started, timedOut, cancelled };
            if (direct) {
                const commandExecuted = child.pid !== undefined;
                const code = cancelled ? 'CANCELLED' : timedOut ? 'TIMEOUT' : error ? 'PROGRAM_START_FAILED' : undefined;
                const message = cancelled ? 'The request was cancelled.' : timedOut ? 'The executable exceeded its time limit.' : 'The executable could not be started.';
                resolve(directResult({
                    ...output, mode: 'direct', shell: null, signal: exitSignal ?? null, commandExecuted,
                    outputTruncated: truncated, maxOutputCharsApplied: outputLimit,
                    ...(commandExecuted && exitCode !== 0 ? { commandFailed: true } : {}),
                    ...(code ? { error: { code, message, retryable: false } } : {}),
                }, !!code));
                return;
            }
            resolve(result({ program, args, ...output, truncated, ...(error ? { error: { code: 'PROGRAM_FAILED', message: error.slice(0, 1000), retryable: false } } : {}) }, !!error || exitCode !== 0 || timedOut || cancelled));
        };
        const kill = () => {
            if (child.pid) {
                try {
                    if (process.platform === 'win32')
                        spawn(direct ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe') : 'taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => { try {
                            child.kill();
                        }
                        catch { } });
                    else
                        process.kill(-child.pid, 'SIGKILL');
                }
                catch {
                    try {
                        child.kill();
                    }
                    catch { }
                }
            }
            fallback = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); finish(null, 'Process termination could not be confirmed.'); }, 2000);
        };
        const abort = () => { cancelled = true; kill(); };
        const timer = setTimeout(() => { timedOut = true; kill(); }, Math.min(110000, Math.max(1, timeoutMs)));
        signal?.addEventListener('abort', abort, { once: true });
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (s: string) => { stdout = capture(stdout, s); });
        child.stderr.on('data', (s: string) => { stderr = capture(stderr, s); });
        child.on('error', e => finish(null, e.message));
        child.on('close', (code, exitSignal) => finish(code, undefined, exitSignal));
        if (signal?.aborted)
            abort();
    });
}
