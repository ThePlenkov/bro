/**
 * @broject/command — a bootstrap for ANY CLI.
 *
 * The package knows nothing about bro, beads, the bus or the fleet: it
 * is the generic half. A CLI is a COMMAND — a declaration that holds
 * PLUGINS (leaf commands) and COMMANDS (nested commands). Nesting is
 * the tree, and the tree belongs to the caller:
 *
 *   const cli = defineCommand({
 *     name: 'mytool',
 *     summary: '…',
 *     plugins: [statusCommand],
 *     commands: [defineCommand({ name: 'db', summary: '…', plugins: [...] })],
 *   })
 *
 * A command is not executable by itself — the BIN decides what is
 * executable. Any command can be mounted as a bin of its own, because a
 * command is self-contained: the same `ask` a router mounts is
 * mountable as `router-ask` without a second implementation.
 *
 * Zero dependencies on purpose: the bootstrap is the bottom of the
 * stack, and every CLI above it may differ in everything but the
 * dispatch.
 */
import { writeSync } from 'node:fs';

/** The exit codes a CLI reports — the shared taxonomy every bro-family
 *  CLI uses, and the generic half of it. */
export const EXIT = {
  /** success — including explicit `--help`. */
  ok: 0,
  /** failure / negative verdict. */
  error: 1,
  /** usage error — bad flag, missing arg, unknown command. */
  usage: 2,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export type CommandErrorKind = 'config' | 'usage' | 'runtime' | 'io' | 'external';

export interface CommandErrorOptions {
  kind: CommandErrorKind;
  code?: ExitCode;
  usage?: string;
  hint?: string;
  details?: unknown;
  cause?: unknown;
}

/** A command failure that must be rendered by the process host. */
export class CommandError extends Error {
  readonly code: ExitCode;
  readonly kind: CommandErrorKind;
  readonly usage?: string;
  readonly hint?: string;
  readonly details?: unknown;
  readonly cause?: unknown;

  constructor(message: string, options: CommandErrorOptions) {
    super(message);
    this.name = 'CommandError';
    this.kind = options.kind;
    this.code = options.code ?? (options.kind === 'usage' ? EXIT.usage : EXIT.error);
    this.usage = options.usage;
    this.hint = options.hint;
    this.details = options.details;
    this.cause = options.cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isCommandError(error: unknown): error is CommandError {
  return (
    error instanceof CommandError ||
    (error !== null &&
      typeof error === 'object' &&
      (error as { name?: unknown }).name === 'CommandError')
  );
}

export function normalizeCommandError(error: unknown): CommandError {
  if (isCommandError(error)) return error;
  return new CommandError(error instanceof Error ? error.message : String(error), {
    kind: 'runtime',
    cause: error,
  });
}

/** Where the usage text goes — stdout for `--help`, stderr for a usage
 *  error. Injectable so a host can capture it in a test. */
export interface UsageWriter {
  write(code: ExitCode, text: string): void;
}

const defaultWriter: UsageWriter = {
  write(code, text) {
    const fd = code === EXIT.ok ? 1 : 2;
    try {
      writeSync(fd, text.endsWith('\n') ? text : `${text}\n`);
    } catch (error: unknown) {
      // A consumer closing a pipe is a normal termination condition for a
      // CLI (for example, `bro --help | head -n 0`). Node's synchronous
      // write surfaces EPIPE as a throw, so do not turn it into an
      // unhandled error while preserving all other I/O failures.
      if (
        error === null ||
        typeof error !== 'object' ||
        (error as { code?: unknown }).code !== 'EPIPE'
      ) {
        throw error;
      }
    }
  },
};

let usageWriter: UsageWriter = defaultWriter;

/** Swap the usage writer (a test captures it; a host may route it). */
export function setUsageWriter(writer: UsageWriter): void {
  usageWriter = writer;
}

/** Turn usage output into a host-rendered command result. */
export function printUsage(text: string, code: ExitCode): never {
  throw new CommandError('', {
    kind: code === EXIT.usage ? 'usage' : 'runtime',
    code,
    usage: text,
  });
}

/** Render exactly once at a standalone host boundary. */
export function renderCommandError(error: unknown): ExitCode {
  const normalized = normalizeCommandError(error);
  if (normalized.message !== '') usageWriter.write(normalized.code, normalized.message);
  if (normalized.hint !== undefined) usageWriter.write(normalized.code, normalized.hint);
  if (normalized.usage !== undefined) usageWriter.write(normalized.code, normalized.usage);
  return normalized.code;
}

/** Warn about a deprecated spelling — the same one-shot discipline the
 *  bro-family CLIs use. */
export function warnDeprecated(what: string, advice?: string): void {
  console.error(`warning: ${what} is deprecated${advice === undefined ? '' : ` — ${advice}`}`);
}
