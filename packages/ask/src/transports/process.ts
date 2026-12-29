import { spawn } from 'node:child_process';
import { killGroup, trackChild } from '@broject/core';
import { MAX_CAPTURE, MAX_DIAGNOSTIC, TransportFailure, truncateAnswer } from './shared.ts';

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

interface ProcessHandlers {
  output: (chunk: string) => void;
  exit?: () => void;
  finish: (error?: Error) => void;
}

/** Both stdin users must arm stream error handlers before their first write.
 * A detached group is supervised, not fire-and-forget: even a wrapper that
 * has already exited may have descendants holding our pipes open. */
export function spawnAdvisor(command: string[], label: string, handlers: ProcessHandlers) {
  const [file, ...argv] = command;
  const child = spawn(file, argv, {
    shell: false,
    stdio: 'pipe',
    detached: true,
    windowsHide: true,
  });
  trackChild(child);
  const stderr = new TextCapture(MAX_DIAGNOSTIC);
  let settled = false;
  let pendingWrites = 0;

  function finish(error?: Error): void {
    if (settled) return;
    settled = true;
    handlers.finish(error);
  }

  function stop(error?: Error): void {
    if (settled) return;
    finish(error);
    killGroup(child);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }

  const ioError = (stream: string) => (error: Error) => {
    stop(
      new TransportFailure(`${label}: ${stream}: ${error.message}`, { errorClass: 'ProcessIO' })
    );
  };
  // EPIPE can arrive as a stream error; if exit destroys the pipe first,
  // ECANCELED may reach only the write callback. Both use the same stop.
  const stdinError = ioError('stdin');
  function write(input: string): void {
    pendingWrites++;
    child.stdin.write(input, error => {
      pendingWrites--;
      if (error) stdinError(error);
    });
  }

  function end(input: string): void {
    if (input) write(input);
    child.stdin.end();
  }

  child.on('error', ioError('spawn'));
  child.stdin.on('error', stdinError);
  child.stdout.on('error', ioError('stdout'));
  child.stderr.on('error', ioError('stderr'));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.append(chunk));
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    try {
      handlers.output(chunk);
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
    }
  });
  if (handlers.exit) child.once('exit', handlers.exit);
  child.once('close', (code, signal) => {
    if (code === 0 && pendingWrites > 0) return stdinError(new Error('closed mid-write'));
    if (code === 0) return finish();
    const detail = stderr.result();
    const description = `${label}: exited ${signal ?? code}`;
    finish(
      new TransportFailure(detail ? `${description}: ${detail}` : description, {
        errorClass: 'ProcessExit',
        ...(code !== null ? { exitCode: code } : {}),
        ...(signal !== null ? { signal } : {}),
      })
    );
  });
  return { write, end, stop };
}
