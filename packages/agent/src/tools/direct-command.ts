import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ToolResult } from 'brc-shared';
import { getCallContext } from '../context.js';
import { commandManager } from '../core/command-manager.js';
import { validatePath } from '../core/tools/filesystem.js';
import { AgentError, errorCode, failure } from '../runtime/errors.js';
import { runProgram } from '../runtime/program-runner.js';

const windows = process.platform === 'win32';
const maxTimeoutMs = 110_000;
const posixBinarySignatures = new Set([
  0x7f454c46, // ELF
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, // Mach-O
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, // Mach-O universal
]);

export const DirectCommandSchema = z.object({
  program: z.string().min(1).max(4096).regex(/^[^\0\r\n]+$/),
  argv: z.array(z.string().max(32768).regex(/^[^\0]*$/)).max(100).optional(),
  cwd: z.string().min(1),
  timeout_ms: z.number().int().min(1).optional(),
  maxOutputChars: z.number().int().min(1000).max(80000).optional(),
}).strict();

function rejected(code: string, message: string): ToolResult {
  const output = failure(new AgentError(code, message));
  return { ...output, structuredContent: { ...output.structuredContent, mode: 'direct', shell: null, commandExecuted: false } };
}

async function isExecutable(file: string): Promise<boolean> {
  if (!(await fs.stat(file)).isFile()) return false;
  if (windows) return /\.exe$/i.test(file);
  await fs.access(file, constants.X_OK);
  // Reject executable text without a shebang before spawn. Some POSIX
  // execvp implementations otherwise pass unrecognized files to /bin/sh.
  const handle = await fs.open(file, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return (bytesRead >= 2 && header[0] === 0x23 && header[1] === 0x21) ||
      (bytesRead === 4 && posixBinarySignatures.has(header.readUInt32BE()));
  } finally {
    await handle.close();
  }
}

async function resolveExecutable(program: string): Promise<string | undefined> {
  const absolute = path.isAbsolute(program);
  if (!absolute && (program.includes('/') || (windows && /[\\:]/.test(program)))) return;
  if (windows && program.slice(path.parse(program).root.length).includes(':')) return;
  const extension = path.extname(program).toLowerCase();
  if (windows && extension && extension !== '.exe') return;
  const file = windows && !extension ? `${program}.exe` : program;
  const directories = (process.env.PATH ?? '').split(path.delimiter)
    .map(entry => windows ? entry.replace(/^"(.*)"$/, '$1') : entry)
    .filter(entry => path.isAbsolute(entry));
  const candidates = absolute ? [file] : directories.map(directory => path.join(directory, file));
  for (const candidate of candidates) {
    try {
      const resolved = await fs.realpath(candidate);
      if (await isExecutable(resolved)) return resolved;
    } catch {
      // A PATH entry can disappear or be inaccessible. Check the next entry.
    }
  }
}

async function allowedByCommandPolicy(programs: string[], argv: string[]): Promise<boolean> {
  const names = programs.map(program => path.basename(program));
  const candidates = new Set([...names, ...argv]);
  if (windows) {
    for (const name of names) candidates.add(name.replace(/\.exe$/i, ''));
  }
  for (const command of candidates) {
    if (command && !await commandManager.validateCommand(command)) return false;
  }
  return true;
}

export async function handleDirectCommand(raw: unknown): Promise<ToolResult> {
  const parsed = DirectCommandSchema.safeParse(raw);
  if (!parsed.success) return rejected('INVALID_ARGUMENT', 'Specify a program, an absolute cwd and optional string arguments.');
  const { program, argv = [], timeout_ms = 60_000, maxOutputChars } = parsed.data;
  const context = getCallContext();
  if (context?.signal?.aborted) return rejected('CANCELLED', 'The request was cancelled before starting the executable.');

  let cwd: string;
  try {
    if (!path.isAbsolute(parsed.data.cwd)) throw new Error();
    cwd = await validatePath(parsed.data.cwd);
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error();
  } catch {
    return rejected('INVALID_CWD', 'cwd must be an existing, allowed absolute directory on this device.');
  }

  const executable = await resolveExecutable(program);
  if (!await allowedByCommandPolicy(executable ? [program, executable] : [program], argv)) {
    return rejected('COMMAND_BLOCKED', 'This invocation is blocked by the local agent policy.');
  }
  if (!executable) return rejected('PROGRAM_START_FAILED', windows
    ? 'An executable .exe was not found. Use an executable path or a name on PATH.'
    : 'An executable file was not found. Use an executable path or a name on PATH.');

  const remainingMs = (context?.deadline ?? Date.now() + maxTimeoutMs) - Date.now();
  if (remainingMs <= 0) return rejected('TIMEOUT', 'The request deadline expired before starting the executable.');
  try {
    return await runProgram(executable, argv, cwd, Math.min(timeout_ms, remainingMs, maxTimeoutMs), { mode: 'direct', maxOutputChars });
  } catch (error) {
    if (context?.signal?.aborted || errorCode(error) === 'CANCELLED') return rejected('CANCELLED', 'The request was cancelled before starting the executable.');
    if (errorCode(error) === 'COMMAND_DENIED') return rejected('COMMAND_BLOCKED', 'This invocation is blocked by the local agent policy.');
    return rejected('PROGRAM_START_FAILED', 'The executable could not be started.');
  }
}
