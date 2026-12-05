/**
 * The develop stage's workspace seams (specs/BRO-21-ship.spec.md slice
 * S6) — the review-ahead work order over the repo's spec and
 * `REVIEW.md`, the command runner the push guards and AC test commands
 * run through, and the `ship.prePush` list.
 *
 * Commands are split into argv (no shell) and run with the slice
 * worktree as cwd; the child inherits the environment, so no
 * credential ever travels in argv.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { loadConfig } from '@broject/core';
import {
  type CommandResult,
  type FanoutDeps,
  type InceptSlice,
  type RunCommand,
  reviewPolicyOf,
  type StageCall,
  specRequirementTexts,
  workOrder,
} from '@broject/pipeline';
import { shellWords } from '@broject/providers';
import { repoRoot } from '@broject/spec';
import { type ShipConfig, shipSection } from './commands/ship-config.ts';
import { inceptWorkspace } from './incept-workspace.ts';
import { readContained } from './spec-io.ts';

export class DevelopWorkspaceError extends Error {
  constructor(message: string) {
    super(`develop: ${message}`);
    this.name = 'DevelopWorkspaceError';
  }
}

/** Output kept from one command — the guard tail is cut from it. */
const MAX_BUFFER = 16 * 1024 * 1024;

/** The execution budget per command. Verification can never block
 *  indefinitely: a hung filesystem or a stuck check is a red command
 *  after the budget, so the pipeline reports a visible failure instead
 *  of waiting forever on an answer that will not come. */
export const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

/** The production command seam — argv split, no shell, cwd = the
 *  worktree, bounded by the execution budget. A command that cannot
 *  start fails loud (an unrunnable guard is not a green one); a signal
 *  kill — including the budget expiry — is a red exit whose output
 *  names the kill, never a silent pass. */
export function commandRunner(
  command: string,
  cwd: string,
  timeoutMs: number = COMMAND_TIMEOUT_MS
): CommandResult {
  const words = shellWords(command);
  if (words.length === 0) throw new DevelopWorkspaceError('empty command');
  const [bin, ...args] = words;
  const res = spawnSync(bin, args, {
    cwd,
    shell: false,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: timeoutMs,
  });
  // a signal kill carries an error object too (ETIMEDOUT on budget
  // expiry) — that is a RED command, not an unrunnable one: the child
  // ran and was stopped. Only a child that never started fails loud.
  if (res.error !== undefined && res.signal === null) {
    throw new DevelopWorkspaceError(`${JSON.stringify(command)} did not run: ${res.error.message}`);
  }
  const killed =
    res.status === null && res.signal !== null
      ? `\n[killed by ${res.signal} — the command did not finish inside its budget]`
      : '';
  return { code: res.status ?? 1, output: `${res.stdout}${res.stderr}${killed}` };
}

/** The repo's `ship` section — validated (a bypassing guard fails loud). */
export function shipConfigOf(dir: string): ShipConfig {
  return shipSection((loadConfig(dir) as unknown as Record<string, unknown>).ship);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The spec the run incepted — the incept stage's key and path. */
function specRefOf(call: StageCall): { key: string; path?: string } {
  const incept = call.ctx.incept;
  if (!isRecord(incept) || typeof incept.key !== 'string') {
    throw new DevelopWorkspaceError('the run carries no incepted spec');
  }
  return typeof incept.path === 'string'
    ? { key: incept.key, path: incept.path }
    : { key: incept.key };
}

const isMissing = (e: unknown): boolean => e instanceof Error && 'code' in e && e.code === 'ENOENT';

/** `REVIEW.md` at the repo root — absent is an empty policy; any other
 *  read failure (a symlink escape, a permission error) fails loud. */
function reviewText(root: string): string {
  try {
    return readContained({ root, path: join(root, 'REVIEW.md') });
  } catch (e) {
    if (isMissing(e)) return '';
    throw e;
  }
}

/** The work-order seam over the repo at `dir`. */
export function developWorkspace(dir: string): Pick<FanoutDeps, 'workOrder'> & {
  prePush: string[];
  run: RunCommand;
} {
  const prePush = shipConfigOf(dir).prePush;
  const root = repoRoot(dir);
  const specs = inceptWorkspace(dir);
  return {
    prePush,
    run: commandRunner,
    workOrder: async (call: StageCall, slice: InceptSlice) => {
      const ref = specRefOf(call);
      const { text } = await specs.read(call, ref);
      const texts = new Map(specRequirementTexts(text).map(r => [r.id, r.text]));
      return workOrder({
        task: slice.id,
        title: slice.title,
        spec: ref.key,
        requirements: slice.requirements,
        texts,
        policy: reviewPolicyOf(reviewText(root)),
        prePush,
      });
    },
  };
}
