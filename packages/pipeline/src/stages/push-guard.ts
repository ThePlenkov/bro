/**
 * Push guards (specs/BRO-21-ship.spec.md §Push guards, slice S6) —
 * `ship.prePush` is an ordered list of commands (`npm run check:sast`,
 * …) that runs in the slice worktree before every push. Unlike `guard`
 * defs, which nudge and never block, these are gates: the first red
 * command stops the list, the push never happens, and the red command
 * plus its output tail become the scoped fix round's notes (R7).
 *
 * Bypass is refused at both ends: a configured command carrying
 * `--no-verify` fails validation, and nothing here can skip a guard —
 * the list runs in order, every time, or the push is withheld.
 */
import type { MaybePromise } from '@broject/core';

/** One command's result — the exit code and its combined output. */
export interface CommandResult {
  code: number;
  output: string;
}

/** The command seam — runs one configured command line in `cwd`.
 *  Production splits the line into argv (no shell); tests fake it. */
export type RunCommand = (command: string, cwd: string) => MaybePromise<CommandResult>;

/** The first red guard — what the fix round addresses. */
export interface GuardRed {
  command: string;
  code: number;
  /** the bounded tail of the command's output */
  tail: string;
}

export type GuardOutcome =
  | { status: 'green'; ran: string[] }
  | { status: 'red'; ran: string[]; red: GuardRed };

/** Flags that skip git hooks — never permitted in a guard or a push. */
export const BYPASS_FLAGS: readonly string[] = ['--no-verify'];

/** Output kept per red guard — enough to act on, bounded for the journal. */
export const GUARD_TAIL_CHARS = 2000;

export class PushGuardError extends Error {
  constructor(message: string) {
    super(`push guard: ${message}`);
    this.name = 'PushGuardError';
  }
}

/** A command line carrying a bypass flag as one of its tokens. */
export const bypasses = (command: string): boolean =>
  command.split(/\s+/).some(token => BYPASS_FLAGS.includes(token));

/** One configured guard — a non-empty string with no bypass flag. */
function checkGuardCommand(cmd: unknown, i: number): string {
  if (typeof cmd !== 'string' || cmd.trim() === '') {
    throw new PushGuardError(`prePush[${i}] must be a non-empty command string`);
  }
  if (bypasses(cmd)) {
    throw new PushGuardError(`prePush[${i}] ${JSON.stringify(cmd)} bypasses hooks — forbidden`);
  }
  return cmd.trim();
}

/** The configured guard list — non-empty strings, no bypass flag.
 *  Invalid input fails loud: a dropped guard would turn the gate into
 *  a no-op. */
export function checkGuardCommands(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new PushGuardError('prePush must be an array of commands');
  return raw.map((cmd: unknown, i: number) => checkGuardCommand(cmd, i));
}

/** The last `max` characters of `text` — the part a failure names. */
export function outputTail(text: string, max = GUARD_TAIL_CHARS): string {
  const t = text.trimEnd();
  return t.length <= max ? t : `…${t.slice(t.length - max)}`;
}

/** What one guard pass runs — the ordered list, where, and through
 *  which seam. One typed struct instead of loose string arguments. */
export interface PushGuardRun {
  commands: readonly string[];
  /** the slice worktree every command runs in */
  cwd: string;
  run: RunCommand;
}

/**
 * Run `commands` in order in `cwd`, stopping at the first red one.
 * One command in flight at a time — the promise chain makes the
 * sequencing explicit. A seam throw propagates: an unrunnable guard
 * is not a green one.
 */
export async function runPushGuards(pass: PushGuardRun): Promise<GuardOutcome> {
  const { commands, cwd, run } = pass;
  const ran: string[] = [];
  const red = await commands.reduce<Promise<GuardRed | undefined>>(async (previous, command) => {
    const prior = await previous;
    if (prior !== undefined) return prior;
    if (bypasses(command)) throw new PushGuardError(`${JSON.stringify(command)} bypasses hooks`);
    ran.push(command);
    const res = await run(command, cwd);
    return res.code === 0 ? undefined : { command, code: res.code, tail: outputTail(res.output) };
  }, Promise.resolve(undefined));
  return red === undefined ? { status: 'green', ran } : { status: 'red', ran, red };
}

/** The scoped fix round's notes for a red guard — non-empty by
 *  construction (the command is non-empty). */
export function guardFixNotes(red: GuardRed): string {
  const tail = red.tail === '' ? '' : ` — output tail:\n${red.tail}`;
  return (
    `push guard \`${red.command}\` failed (exit ${red.code}); fix it in this worktree and ` +
    `re-run it — the push is withheld until every guard is green, and --no-verify is forbidden${tail}`
  );
}
