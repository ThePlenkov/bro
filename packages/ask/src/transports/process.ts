import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Writable } from 'node:stream';
import { killGroup, trackChild } from '@broject/core';
import { MAX_CAPTURE, MAX_DIAGNOSTIC, TransportFailure, truncateAnswer } from './shared.ts';

const SIGKILL_GRACE_MS = 1_500;

/** Count the trimmed stream, but only retain the portion we can return. */
export class TextCapture {
  private prefix = '';
  private seen = 0;
  private trimmed = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.min(limit, MAX_CAPTURE);
  }

  append(chunk: string): void {
    const text = this.seen === 0 ? chunk.trimStart() : chunk;
    const end = text.trimEnd().length;
    if (end > 0) this.trimmed = this.seen + end;
    this.seen += text.length;
    if (this.prefix.length < this.limit) {
      this.prefix += text.slice(0, this.limit - this.prefix.length);
    }
  }

  result(): string {
    return truncateAnswer(this.prefix, this.limit, this.trimmed);
  }
}

interface AdvisorOptions {
  command: string[];
  label: string;
  output: (chunk: string) => void;
  exit?: () => void;
  finish: (error?: Error) => void;
}

function signalGroup(child: ChildProcessWithoutNullStreams, signal: 'SIGTERM' | 0): boolean {
  if (child.pid === undefined) return false;
  try {
    return process.kill(-child.pid, signal);
  } catch {
    // Same direct-child fallback as killGroup on platforms without group signals.
    return child.kill(signal);
  }
}

/** Keep draining during grace. A wrapper's close only cancels escalation
 * when the whole group is gone, including descendants with private pipes. */
function terminateGroup(child: ChildProcessWithoutNullStreams): void {
  const signalled = signalGroup(child, 'SIGTERM');
  child.stdin.destroy();
  const release = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  if (!signalled) {
    release();
    return;
  }
  const escalation = setTimeout(() => {
    killGroup(child);
    release();
  }, SIGKILL_GRACE_MS);
  child.once('close', () => {
    if (!signalGroup(child, 0)) clearTimeout(escalation);
  });
}

/** EPIPE can arrive as a stream error; ECANCELED may only reach the write
 * callback. Arm both paths before either transport sends its first byte. */
function advisorInput(stdin: Writable, fail: (error: Error) => void) {
  let pending = 0;
  stdin.on('error', fail);
  function write(input: string): void {
    pending++;
    stdin.write(input, error => {
      pending--;
      if (error) fail(error);
    });
  }
  return {
    write,
    end(input: string) {
      if (input) write(input);
      stdin.end();
    },
    get writing() {
      return pending > 0;
    },
  };
}

function exitFailure(status: {
  label: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: TextCapture;
}): TransportFailure {
  const { label, code, signal } = status;
  const description = `${label}: exited ${signal ?? code}`;
  return new TransportFailure(description, {
    errorClass: 'ProcessExit',
    ...(code !== null ? { exitCode: code } : {}),
    ...(signal !== null ? { signal } : {}),
  });
}

export function spawnAdvisor({ command, label, output, finish, exit }: AdvisorOptions) {
  const [file, ...argv] = command;
  const child = spawn(file, argv, {
    shell: false,
    stdio: 'pipe',
    detached: true,
    windowsHide: true,
  });
  trackChild(child);
  const stderr = new TextCapture(MAX_DIAGNOSTIC);
  let stopped = false;

  // Every terminal path, including successful close, owns group cleanup once.
  function stop(error?: Error): void {
    if (stopped) return;
    stopped = true;
    terminateGroup(child);
    finish(error);
  }
  const ioError = (stream: string) => (error: Error) => {
    stop(
      new TransportFailure(`${label}: ${stream}: ${error.message}`, { errorClass: 'ProcessIO' })
    );
  };
  const stdinError = ioError('stdin');
  const input = advisorInput(child.stdin, stdinError);
  child.on('error', ioError('spawn'));
  child.stdout.on('error', ioError('stdout'));
  child.stderr.on('error', ioError('stderr'));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr.append(chunk);
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stopped) return;
    try {
      output(chunk);
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
    }
  });
  if (exit) child.once('exit', exit);
  child.once('close', (code, signal) => {
    if (code === 0 && input.writing) {
      stdinError(new Error('closed mid-write'));
      return;
    }
    stop(code === 0 ? undefined : exitFailure({ label, code, signal, stderr }));
  });
  return {
    write: (chunk: string) => {
      input.write(chunk);
    },
    end: (chunk: string) => {
      input.end(chunk);
    },
    stop,
  };
}
