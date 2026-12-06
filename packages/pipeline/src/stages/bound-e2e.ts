/**
 * The minimal bound `e2e` engine (specs/BRO-21-ship.spec.md slice S6)
 * — the verify slot of a slice's child run, bound to real commands:
 *
 * 1. the `ship.prePush` guards run in the slice worktree, in order; the
 *    first red one is a `failed` verdict whose notes scope the fix
 *    round to that guard — the push is withheld (R7: a red guard
 *    produces a fix round, never a push);
 * 2. every acceptance criterion must name its test command
 *    (`` test: `npm test -- ship` ``); an item with no criteria, or
 *    any criterion without a command, is `unverifiable` — nothing is
 *    guessed;
 * 3. each command runs in the worktree through {@link verifyStage} —
 *    exit 0 is a passing row, its proof a `test-run` ref;
 * 4. only a green, verified slice is pushed (the optional `push` seam).
 */
import type { MaybePromise, TaskSpec } from '@broject/core';
import type { StageProbe } from '../learning.ts';
import type { EngineHandler, EngineResult, StageCall } from '../runner.ts';
import {
  type GuardRed,
  guardFixNotes,
  outputTail,
  type RunCommand,
  runPushGuards,
} from './push-guard.ts';
import { acListOf, type VerifyPayload, type VerifySpec, verifyStage } from './verify.ts';

export interface BoundE2eDeps {
  taskSpec: VerifySpec;
  /** the command seam guards and AC test commands run through */
  run: RunCommand;
  /** the `ship.prePush` guard commands, in order */
  prePush: readonly string[];
  /** push the verified slice from its worktree — never with a bypass */
  push?: (call: StageCall, worktree: string) => MaybePromise<void>;
  /** open the pushed slice's pull request (bro-blzlc) — runs once, after
   *  a verified tree's push succeeds, and its identity is journaled as
   *  `draft_pr` so review/accept/merge resolve the same object. PR
   *  creation belongs to verify-push, not review or accept: review is
   *  complexity-gated (a cheap slice skips it yet still needs its PR),
   *  and accept emits the PR as evidence — it cannot create the object
   *  it presents. A publish failure throws: a pushed slice with no
   *  review object is a loud project error, never a silent skip. */
  publish?: (call: StageCall, worktree: string) => MaybePromise<{ pr: string }>;
  /** deterministic committed-tree preparation before cleanliness and
   *  guards are read — the production seam carries the spec file into
   *  the slice commit here. Runs before `dirtyTreeFailure` so the tree
   *  the guards and ACs prove is exactly the tree later pushed. */
  prepare?: (call: StageCall, worktree: string) => MaybePromise<void>;
  probe?: StageProbe;
}

export interface BoundE2ePayload extends VerifyPayload {
  /** the guard commands that ran (green ones, then the red one) */
  guards?: string[];
  /** the red guard — present on a guard-failed verdict */
  guard?: GuardRed;
  /** the criteria without a test command — present on `unverifiable` */
  untestable?: string[];
  /** bounded `git status --porcelain` output — present when uncommitted
   *  work made the committed tree unprovable */
  dirty?: string;
  pushed?: boolean;
  /** the implementation PR the publish seam opened — the identity
   *  downstream stages (review/accept/merge) resolve */
  draft_pr?: string;
}

export class BoundE2eError extends Error {
  constructor(message: string) {
    super(`e2e: ${message}`);
    this.name = 'BoundE2eError';
  }
}

const TEST_MARK = 'test:';

/** The test command an acceptance criterion names — the backticked
 *  span right after a `test:` marker — or undefined. */
export function testCommandOf(ac: string): string | undefined {
  const at = ac.toLowerCase().indexOf(TEST_MARK);
  if (at === -1) return undefined;
  const rest = ac.slice(at + TEST_MARK.length).trimStart();
  if (!rest.startsWith('`')) return undefined;
  const end = rest.indexOf('`', 1);
  const cmd = end === -1 ? '' : rest.slice(1, end).trim();
  return cmd === '' ? undefined : cmd;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The slice worktree the work stage recorded — stage-scoped first,
 *  then the flat merge. No worktree fails loud: guards that cannot
 *  run are not green. */
export function worktreeOf(call: StageCall): string {
  const work = call.ctx.work;
  const scoped = isRecord(work) ? work.worktree : undefined;
  const wt = typeof scoped === 'string' ? scoped : call.ctx.worktree;
  if (typeof wt !== 'string' || wt.trim() === '') {
    throw new BoundE2eError(`item ${JSON.stringify(call.item)} has no recorded worktree`);
  }
  return wt;
}

function specOf(deps: BoundE2eDeps, call: StageCall): TaskSpec {
  const spec = deps.taskSpec.spec(call.item);
  if (spec === undefined)
    throw new BoundE2eError(`item "${call.item}" is not in the task spec store`);
  return spec;
}

const guardRed = (guards: string[], red: GuardRed): EngineResult => {
  const payload: BoundE2ePayload = {
    rows: [],
    summary: `push guard \`${red.command}\` failed — push withheld`,
    notes: guardFixNotes(red),
    guards,
    guard: red,
  };
  return { verdict: 'failed', payload };
};

const untestable = (missing: string[]): EngineResult => {
  const payload: BoundE2ePayload = {
    rows: [],
    summary:
      missing.length === 0
        ? 'no declared acceptance criteria — the item cannot be verified'
        : `${missing.length} acceptance criteria name no test command — the item cannot be verified`,
    untestable: missing,
  };
  return { verdict: 'unverifiable', payload };
};

/** One bound run — the seams, the stage call, the slice's worktree. */
interface Site {
  deps: BoundE2eDeps;
  call: StageCall;
  cwd: string;
}

/** The AC seam over the worktree: run the criterion's command. */
function acRunner(site: Site) {
  return async (_call: StageCall, ac: string) => {
    const cmd = testCommandOf(ac);
    if (cmd === undefined) throw new BoundE2eError(`criterion has no test command: ${ac}`);
    const res = await site.deps.run(cmd, site.cwd);
    return {
      ac,
      verdict: res.code === 0 ? ('pass' as const) : ('fail' as const),
      proof: { kind: 'test-run' as const, ref: `${cmd} (exit ${res.code})` },
    };
  };
}

/** The verify engine over the worktree's test commands. */
const verifierFor = (site: Site) =>
  verifyStage({
    taskSpec: site.deps.taskSpec,
    e2e: acRunner(site),
    ...(site.deps.probe === undefined ? {} : { probe: site.deps.probe }),
  });

const CLEAN_TREE_COMMAND = 'git status --porcelain';
const COMMITTED_REV_COMMAND = 'git rev-parse HEAD';

/** The bounded clean-tree probe — a status command that cannot answer
 *  fails loud rather than reporting an unprovable tree as clean. */
async function cleanStateOf(site: Site): Promise<string> {
  const res = await site.deps.run(CLEAN_TREE_COMMAND, site.cwd);
  if (res.code !== 0) {
    throw new BoundE2eError(
      `cannot prove the worktree state — ${CLEAN_TREE_COMMAND} exited ${res.code}`
    );
  }
  return outputTail(res.output);
}

/** The committed revision the verification binds to — push publishes
 *  exactly this commit, so the evidence must name the same one. */
async function committedRevOf(site: Site): Promise<string> {
  const res = await site.deps.run(COMMITTED_REV_COMMAND, site.cwd);
  if (res.code !== 0) {
    throw new BoundE2eError(
      `cannot prove the committed revision — ${COMMITTED_REV_COMMAND} exited ${res.code}`
    );
  }
  return res.output.trim();
}

/** The committed-tree contract (bro-l42lx.19): verify proves the tree a
 *  push publishes, so uncommitted work is a scoped failure before guards
 *  or acceptance commands run. A dirty tree is never "almost verified" —
 *  its evidence would describe files HEAD does not carry. */
async function dirtyTreeFailure(site: Site): Promise<EngineResult | undefined> {
  const dirty = await cleanStateOf(site);
  if (dirty === '') return undefined;
  const payload: BoundE2ePayload = {
    rows: [],
    summary: 'the worktree is dirty — verification would prove uncommitted work',
    notes:
      'Commit every intended change on the slice branch or revert unintended files, then leave ' +
      '`git status --porcelain` empty. Verification and push publish the committed tree, never ' +
      `dirty worktree edits. Dirty state:\n${dirty}`,
    dirty,
    pushed: false,
  };
  return { verdict: 'failed', payload };
}

/** The drift re-proof (the verify→push binding): the commands verified a
 *  clean tree at one committed revision, so before any push the revision
 *  and the clean state are proven AGAIN. A moved HEAD or a dirtied tree
 *  means the evidence no longer describes what a push publishes — the
 *  verdict is `failed` with the drift as the fix scope, never a push of
 *  unproven content. */
async function driftFailure(site: Site, beforeRev: string): Promise<EngineResult | undefined> {
  const afterRev = await committedRevOf(site);
  const dirty = await cleanStateOf(site);
  if (afterRev === beforeRev && dirty === '') return undefined;
  const moved = afterRev !== beforeRev;
  const detail = moved
    ? `the committed revision moved (${beforeRev} → ${afterRev})`
    : `the worktree is dirty:\n${dirty}`;
  const payload: BoundE2ePayload = {
    rows: [],
    summary: 'the worktree drifted during verification — the evidence cannot bind to a push',
    notes:
      'Verification ran against one committed tree but the worktree changed before the push: ' +
      `${detail}. Re-commit or revert the drift so the tree is clean at one revision, ` +
      'then verification can prove exactly what the push publishes.',
    ...(dirty === '' ? {} : { dirty }),
    pushed: false,
  };
  return { verdict: 'failed', payload };
}

/** Push only a verified item, and only through a bound seam. The
 *  publish seam rides the same gate: a pushed slice becomes a PR in the
 *  same invocation, so the journal can never carry `pushed: true`
 *  without the PR identity a downstream gate resolves. */
async function pushIfVerified(
  site: Site,
  result: EngineResult
): Promise<{ pushed?: boolean; draft_pr?: string }> {
  const push = site.deps.push;
  if (push === undefined) return {};
  if (result.verdict !== 'verified') return { pushed: false };
  await push(site.call, site.cwd);
  const publish = site.deps.publish;
  if (publish === undefined) return { pushed: true };
  const { pr } = await publish(site.call, site.cwd);
  return { pushed: true, draft_pr: pr };
}

async function bound(deps: BoundE2eDeps, call: StageCall): Promise<EngineResult> {
  const acs = acListOf(specOf(deps, call));
  const missing = acs.filter(ac => testCommandOf(ac) === undefined);
  if (acs.length === 0 || missing.length > 0) return untestable(missing);
  const site: Site = { deps, call, cwd: worktreeOf(call) };
  await deps.prepare?.(call, site.cwd);
  const dirty = await dirtyTreeFailure(site);
  if (dirty !== undefined) return dirty;
  const beforeRev = await committedRevOf(site);
  const guards = await runPushGuards({ commands: deps.prePush, cwd: site.cwd, run: deps.run });
  if (guards.status === 'red') return guardRed(guards.ran, guards.red);
  const result = (await verifierFor(site).invoke(call)) as EngineResult;
  if (result.verdict === 'verified') {
    const drift = await driftFailure(site, beforeRev);
    if (drift !== undefined) return drift;
  }
  const payload: BoundE2ePayload = {
    ...(result.payload as VerifyPayload),
    guards: guards.ran,
    ...(await pushIfVerified(site, result)),
  };
  return { verdict: result.verdict, payload };
}

/** The bound e2e engine — like verify, a verdict-less intent re-fires
 *  inside the attempt budget (guards and test commands are re-runnable
 *  checks), so no `recheck` hook. */
export function boundE2eStage(deps: BoundE2eDeps): EngineHandler {
  return { invoke: call => bound(deps, call) };
}
