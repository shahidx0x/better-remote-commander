import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolResult } from 'brc-shared';
import { z } from 'zod';
import { checkCancelled, getCallContext } from '../context.js';
import { commandManager } from '../core/command-manager.js';
import { validatePath } from '../core/tools/filesystem.js';
import { AgentError, failure, result } from '../runtime/errors.js';

const maxSessions = 8;
const idleMs = 5 * 60_000;
// Results carry both text and structured JSON. Control characters can use 13
// bytes across the two copies, so reserve room for both streams and the path.
const outputLimit = 12_000;
const maxFrameBytes = 400_000;
const maxTimeoutMs = 110_000;

export const commandSessionSchema = z.object({
    action: z.enum(['start_session', 'session_command', 'close_session']),
    sessionId: z.string().regex(/^[a-f0-9]{48}$/).optional(),
    cwd: z.string().min(1).max(32_768).optional(),
    command: z.string().min(1).max(32_768).refine(command => !command.includes('\0'), 'Command contains a NUL character.').optional(),
    timeout_ms: z.number().int().min(1).max(maxTimeoutMs).optional(),
}).strict();

// The bootstrap stays fixed. Each user command arrives as a base64 JSON string
// and runs in a different runspace from the framing logic. Its streams are
// drained into bounded buffers and never parsed as control messages.
const bootstrap = String.raw`
$ErrorActionPreference = 'Stop'
$wire = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object Text.UTF8Encoding($false)))
$wire.AutoFlush = $true
[Console]::SetOut([IO.TextWriter]::Null)

Add-Type -ReferencedAssemblies ([System.Management.Automation.PowerShell].Assembly.Location) -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Management.Automation;
using System.Text;

public static class BrCCommandHost {
    // Assign the shell to a kill-on-close job before accepting any user input.
    // The shell is the sole holder of the job handle, so exiting it reaps descendants.
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint bytes);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32")]
    static extern IntPtr GetCurrentProcess();

    public static void ContainProcessTree() {
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception();
        int bytes = IntPtr.Size == 8 ? 144 : 112;
        IntPtr info = Marshal.AllocHGlobal(bytes);
        try {
            Marshal.Copy(new byte[bytes], 0, info, bytes);
            Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
            if (!SetInformationJobObject(job, 9, info, (uint)bytes) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
        } finally {
            Marshal.FreeHGlobal(info);
        }
    }

    public sealed class Capture {
        public readonly StringBuilder Stdout = new StringBuilder();
        public readonly StringBuilder Stderr = new StringBuilder();
        public bool Truncated;
        public int ExitCode;
        const int Limit = __OUTPUT_LIMIT__;

        void Append(StringBuilder target, string value) {
            lock (this) {
                int remaining = Limit - target.Length;
                int length = Math.Min(remaining, value.Length);
                target.Append(value, 0, length);
                if (remaining > length) target.Append('\n');
                else Truncated = true;
            }
        }

        void Drain<T>(PSDataCollection<T> stream, StringBuilder target) {
            stream.DataAdded += delegate {
                foreach (T record in stream.ReadAll()) {
                    object value = record;
                    Append(target, value == null ? "" : value.ToString());
                }
            };
        }

        public Capture(PowerShell shell) {
            using (var output = new PSDataCollection<PSObject>()) {
                Drain(output, Stdout);
                Drain(shell.Streams.Information, Stdout);
                Drain(shell.Streams.Warning, Stderr);
                Drain(shell.Streams.Verbose, Stderr);
                Drain(shell.Streams.Debug, Stderr);
                Drain(shell.Streams.Error, Stderr);
                shell.Streams.Progress.DataAdded += delegate { shell.Streams.Progress.ReadAll(); };
                try {
                    shell.EndInvoke(shell.BeginInvoke<PSObject, PSObject>(null, output));
                    object status = shell.Runspace.SessionStateProxy.GetVariable("LASTEXITCODE");
                    ExitCode = status is int ? (int)status : 0;
                    if (ExitCode == 0 && shell.HadErrors) ExitCode = 1;
                } catch (RuntimeException ex) {
                    Append(Stderr, ex.Message);
                    ExitCode = 1;
                }
            }
        }
    }
}
'@
[BrCCommandHost]::ContainProcessTree()
$runspace = [runspacefactory]::CreateRunspace()
$runspace.Open()
try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        $request = ConvertFrom-Json -InputObject $line
        $capture = $null
        if ($request.operation -eq 'run') {
            $source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($request.command))
            $ps = [powershell]::Create()
            try {
                $ps.Runspace = $runspace
                $runspace.SessionStateProxy.SetVariable('LASTEXITCODE', 0)
                [void]$ps.AddScript($source).AddCommand('Microsoft.PowerShell.Utility\Out-String').AddParameter('Stream')
                $capture = New-Object BrCCommandHost+Capture($ps)
            } finally {
                $ps.Dispose()
            }
        }
        $location = $runspace.SessionStateProxy.Path.CurrentLocation
        $cwd = ''
        if ($location.Provider.Name -eq 'FileSystem') { $cwd = $location.ProviderPath }
        $reply = @{
            token = $request.token; id = $request.id; cwd = $cwd
            stdout = ''; stderr = ''; truncated = $false; exitCode = 0
        }
        if ($null -ne $capture) {
            $reply.stdout = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($capture.Stdout.ToString()))
            $reply.stderr = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($capture.Stderr.ToString()))
            $reply.exitCode = $capture.ExitCode
            $reply.truncated = $capture.Truncated
        }
        $wire.WriteLine((ConvertTo-Json -InputObject $reply -Compress))
    }
} finally {
    $runspace.Dispose()
}
`.replace('__OUTPUT_LIMIT__', String(outputLimit));

const bootstrapArg = Buffer.from(bootstrap, 'utf16le').toString('base64');
const responseSchema = z.object({
    token: z.string(),
    id: z.string(),
    cwd: z.string().max(32_768),
    stdout: z.string().max(outputLimit * 4),
    stderr: z.string().max(outputLimit * 4),
    truncated: z.boolean(),
    exitCode: z.number().int().min(-2147483648).max(2147483647),
}).strict();
type Response = Omit<z.infer<typeof responseSchema>, 'token' | 'id'>;

const opaqueId = () => randomBytes(24).toString('hex');
const protocolError = () => new AgentError('SESSION_DESYNC', 'PowerShell session framing failed. The session was closed.');
const endedError = () => new AgentError('SESSION_CLOSED', 'The PowerShell session closed.');
const sessions = new Map<string, CommandSession>();
const closing = new Set<Promise<void>>();

function decodeOutput(value: string): string {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw protocolError();
    const output = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (output.length > outputLimit) throw protocolError();
    return output;
}

async function allowedCwd(cwd: string): Promise<string> {
    try {
        if (!path.isAbsolute(cwd) || /^[\\/](?![\\/])/.test(cwd)) throw new Error();
        const canonical = await validatePath(cwd);
        if (!(await fs.stat(canonical)).isDirectory()) throw new Error();
        return canonical;
    } catch {
        throw new AgentError('INVALID_CWD', 'The session working directory must be an existing, allowed absolute filesystem path.');
    }
}

class CommandSession {
    readonly id = opaqueId();
    readonly child: ChildProcessWithoutNullStreams;
    busy = true;
    private readonly token = opaqueId();
    private idle?: NodeJS.Timeout;
    private readonly exited: Promise<void>;
    private closed = false;
    private frame = '';
    private pending?: { id: string; settled: (response: Response | AgentError) => void };

    constructor(readonly owner: string, public cwd: string) {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        delete env.NODE_TEST_REPORTER;
        const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const child = this.child = spawn(powershell,
            ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', bootstrapArg],
            { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        // Bootstrap diagnostics are bounded and used only if startup fails.
        let diagnostics = '';
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            if (diagnostics.length < 1000) diagnostics += chunk.slice(0, 1000 - diagnostics.length);
        });
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.receive(chunk));
        child.stdin.on('error', () => { void this.close(protocolError()); });
        this.exited = new Promise(resolve => child.once('close', resolve));
        child.once('error', error => { void this.close(new AgentError('SHELL_START_FAILED', error.message)); });
        child.once('exit', () => {
            const error = this.pending && this.busy && diagnostics
                ? new AgentError('SESSION_CLOSED', diagnostics.replace(/\s+/g, ' ').trim())
                : endedError();
            void this.close(error);
        });
    }

    private receive(chunk: string): void {
        if (this.closed) return;
        this.frame += chunk;
        if (!this.pending || Buffer.byteLength(this.frame) > maxFrameBytes) {
            void this.close(protocolError());
            return;
        }
        const newline = this.frame.indexOf('\n');
        if (newline < 0) return;
        try {
            if (newline !== this.frame.length - 1) throw protocolError();
            const { token, id, stdout, stderr, ...response } = responseSchema.parse(JSON.parse(this.frame));
            if (token !== this.token || id !== this.pending.id) throw protocolError();
            this.frame = '';
            this.pending.settled({ ...response, stdout: decodeOutput(stdout), stderr: decodeOutput(stderr) });
        } catch {
            void this.close(protocolError());
        }
    }

    exchange(operation: 'check' | 'run', command: string | undefined, timeout: number): Promise<Response> {
        if (this.closed) return Promise.reject(endedError());
        const context = getCallContext();
        const signal = context?.signal;
        const budget = Math.min(timeout, (context?.deadline ?? Infinity) - Date.now());
        return new Promise((resolve, reject) => {
            const id = opaqueId();
            const abort = () => { void this.close(new AgentError('CANCELLED', 'The command was cancelled. The session was closed.')); };
            const expire = () => { void this.close(new AgentError('TIMEOUT', 'The PowerShell session timed out and was closed.')); };
            const timer = setTimeout(expire, budget);
            this.pending = {
                id,
                settled: response => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', abort);
                    this.pending = undefined;
                    if (response instanceof AgentError) reject(response);
                    else resolve(response);
                },
            };
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            else if (budget <= 0) expire();
            else this.child.stdin.write(JSON.stringify({
                token: this.token, id, operation,
                command: command === undefined ? '' : Buffer.from(command, 'utf8').toString('base64'),
            }) + '\n');
        });
    }

    acquire(): void {
        if (this.busy) throw new AgentError('SESSION_BUSY', 'A command is already running in this session.');
        clearTimeout(this.idle);
        this.busy = true;
    }

    release(): void {
        this.busy = false;
        if (!this.closed) this.idle = setTimeout(() => { void this.close(); }, idleMs).unref();
    }

    close(error = endedError()): Promise<void> {
        if (!this.closed) {
            this.closed = true;
            clearTimeout(this.idle);
            sessions.delete(this.id);
            this.pending?.settled(error);
            closing.add(this.exited);
            void this.exited.then(() => closing.delete(this.exited));
            // Closing stdin also lets an idle shell terminate cleanly.
            this.child.stdin.destroy();
            this.child.kill();
        }
        return this.exited;
    }
}

export async function closeCommandSessions(): Promise<void> {
    await Promise.all([...closing, ...Array.from(sessions.values(), session => session.close())]);
}

export async function handleCommandSession(raw: unknown): Promise<ToolResult> {
    try {
        const args = commandSessionSchema.parse(raw);
        if (process.platform !== 'win32') throw new AgentError('UNSUPPORTED_PLATFORM', 'PowerShell command sessions require a Windows agent.');
        const context = getCallContext();
        const owner = JSON.stringify([context?.remote ?? false, context?.client?.name ?? null]);
        const timeout = args.timeout_ms ?? 30_000;
        checkCancelled();
        if (args.action === 'start_session') {
            if (!args.cwd || args.sessionId !== undefined || args.command !== undefined)
                throw new AgentError('INVALID_ARGUMENT', 'start_session requires cwd and accepts timeout_ms.');
            const cwd = await allowedCwd(args.cwd);
            checkCancelled();
            if (sessions.size + closing.size >= maxSessions)
                throw new AgentError('SESSION_CAPACITY', 'The Windows agent has reached its command session limit.');
            const session = new CommandSession(owner, cwd);
            sessions.set(session.id, session);
            try {
                const ready = await session.exchange('check', undefined, timeout);
                const current = await allowedCwd(ready.cwd);
                checkCancelled();
                if (path.relative(cwd, current))
                    throw new AgentError('INVALID_CWD', 'PowerShell opened in a different working directory.');
                session.cwd = ready.cwd;
                return result({ action: args.action, sessionId: session.id, cwd: current });
            } catch (error) {
                await session.close();
                throw error;
            } finally {
                session.release();
            }
        }
        if (!args.sessionId || args.cwd !== undefined)
            throw new AgentError('INVALID_ARGUMENT', 'session_command and close_session require sessionId and do not accept cwd.');
        const session = sessions.get(args.sessionId);
        if (session?.owner !== owner)
            throw new AgentError('SESSION_NOT_FOUND', 'No active command session was found for this caller.');
        if (args.action === 'close_session') {
            if (args.command !== undefined || args.timeout_ms !== undefined)
                throw new AgentError('INVALID_ARGUMENT', 'close_session only accepts sessionId.');
            await session.close();
            return result({ action: args.action, sessionId: session.id, closed: true });
        }
        const command = args.command;
        if (!command?.trim()) throw new AgentError('INVALID_ARGUMENT', 'session_command requires a non-empty command.');
        session.acquire();
        try {
            await allowedCwd(session.cwd);
            if (!await commandManager.validateCommand(command))
                throw new AgentError('COMMAND_BLOCKED', 'The command is blocked by agent policy.');
            const response = await session.exchange('run', command, timeout);
            const current = await allowedCwd(response.cwd);
            checkCancelled();
            // Keep PowerShell's original path for the next check in case a junction is retargeted.
            session.cwd = response.cwd;
            return result({ ...response, action: args.action, sessionId: session.id, cwd: current });
        } catch (error) {
            if (!(error instanceof AgentError && error.code === 'COMMAND_BLOCKED')) await session.close();
            throw error;
        } finally {
            session.release();
        }
    } catch (error) {
        return failure(error, getCallContext()?.id);
    }
}
