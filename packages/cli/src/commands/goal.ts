/**
 * `bro goal` — session-scoped completion goals (spec:
 * specs/goal/bro-6vcll.md). Codex's "persisted thread objective" +
 * Claude's `/goal` lifecycle, keyed to bro's session state instead of a
 * vendor runtime.
 *
 *   bro goal <condition…>   set/replace — [--session <id>] [--turns N]
 *   bro goal                status — condition, status, age, evals, verdict
 *   bro goal pause|resume   suspend / reactivate (resume resets evals)
 *   bro goal clear          resolve (aliases: stop, off, reset, none, cancel)
 *                           [--json] everywhere
 *
 * State: canonical rows in the typed coordinate facade dimension
 * `bro.work.goal.v1`. Pre-facade files under
 * `<git-common-dir>/bro/hooks/goal/` are imported once and retired; the
 * sibling `<session>.json.lock` remains the eval/update critical-section
 * lock; completion lifecycle is mirrored into coordinate human gates, while
 * the lock serializes process-local read/eval/write interleavings.
 *
 * Session resolution: `--session` > env (BRO_SESSION_ID, DEVIN_SESSION_ID,
 * CLAUDE_CODE_SESSION_ID, CLAUDE_SESSION_ID, CODEX_SESSION_ID,
 * OPENCODE_SESSION_ID) > the repo
 * seed `_default` — what a bare-shell `bro goal` writes, materialized as
 * the NEXT session's goal when its hook first evaluates it.
 *
 * Verdicts are advisory — the stop hook injects context, never
 * `decision: block` (judge shadow contract; gates not loops).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  createCoordinateFacade,
  hasHelpFlag,
  loadConfig,
  LockTimeout,
  printUsage,
  withFileLock,
  type JudgeAnswer,
} from '@broject/core';
import { appendRow, judgeConfig, judgeFacade } from '@broject/judge';
// .goal resolves through core's loadConfig with goal-config's own
// section schema — NOT loadBroConfig from ../plugins.ts: goal.ts is
// lazy-imported on the hook path (session-start/stop), where the
// registry import would cold-load every plugin anyway
// (specs/bro-36sx7.7.md)
import { goalSection, type GoalConfig } from './goal-config.ts';

export type GoalStatus = 'active' | 'paused' | 'achieved' | 'impossible' | 'budget' | 'cleared';

export interface GoalRecord {
  condition: string;
  status: GoalStatus;
  createdAt: number;
  /** Stop-hook evaluations run against this goal (judged turns only). */
  evals: number;
  /** Turn budget — 0 = no cap. */
  maxTurns: number;
  lastVerdict?: 'met' | 'not_met' | 'impossible' | 'blocked';
  lastReason?: string;
  resolvedAt?: number;
}

/** The repo-level seed — `bro goal` on a bare shell writes here; the
 *  next session's hook materializes it as that session's goal. */
const SEED = '_default';

const SESSION_ENV = [
  'BRO_SESSION_ID',
  'DEVIN_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CODEX_SESSION_ID',
  'OPENCODE_SESSION_ID',
] as const;

/** `<git-common-dir>/bro/hooks/goal` — sibling of the arming markers,
 *  shared across linked worktrees so a goal set in one worktree is
 *  visible to the session running in another. Null outside a git dir. */
function goalDir(dir: string): string | null {
  try {
    // PATH-resolved git is the contract for a user-installed CLI — the
    // NOSONAR must share the callee's line (biome reflows a trailing one)
    const gd = /* NOSONAR */ execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (gd === '') return null;
    // rev-parse answers relative to the CWD it ran in — resolve against
    // `dir` so callers (tests, hooks in worktrees) get an absolute path
    const abs = isAbsolute(gd) ? gd : resolve(dir, gd);
    return join(abs, 'bro', 'hooks', 'goal');
  } catch {
    return null;
  }
}

const safe = (id: string): string => id.replace(/[^\w.-]/g, '_');

function goalPath(dir: string, session: string): string | null {
  const d = goalDir(dir);
  return d ? join(d, `${safe(session)}.json`) : null;
}

/** The session's eval/update lock — serializes the stop hook's
 *  recheck+write against `bro goal pause|clear|set` so a write landing
 *  mid-eval is seen, never clobbered back to active. */
function goalLock(dir: string, session: string): string | null {
  const p = goalPath(dir, session);
  return p === null ? null : `${p}.lock`;
}

/** A mutating verb serializes against an in-flight stop-hook eval —
 *  its read-modify-write must never interleave the eval's recheck+write.
 *  A wedged lock fails open: `bro goal` must keep working. */
const withGoalLock = <T>(dir: string, target: string, fn: () => T): T => {
  const lock = goalLock(dir, target);
  if (lock === null) {
    return fn();
  }
  try {
    return withFileLock(lock, fn, { waitMs: 5_000, label: 'goal update lock' });
  } catch (err) {
    if (err instanceof LockTimeout) {
      return fn();
    }
    throw err;
  }
};

function validGoalCondition(raw: Partial<GoalRecord> | null): string | null {
  if (raw === null) return null;
  if (typeof raw.condition !== 'string') return null;
  return raw.condition === '' ? null : raw.condition;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback;
}

function goalStatusOrDefault(value: unknown): GoalStatus {
  return (typeof value === 'string' ? value : 'active') as GoalStatus;
}

function optionalGoalFields(
  raw: Partial<GoalRecord> | null
): Pick<GoalRecord, 'lastVerdict' | 'lastReason' | 'resolvedAt'> {
  const fields: Partial<GoalRecord> = {};
  if (raw?.lastVerdict !== undefined) fields.lastVerdict = raw.lastVerdict;
  if (raw?.lastReason !== undefined) fields.lastReason = raw.lastReason;
  if (raw?.resolvedAt !== undefined) fields.resolvedAt = raw.resolvedAt;
  return fields;
}

function parseGoalRecord(raw: Partial<GoalRecord> | null): GoalRecord | null {
  const condition = validGoalCondition(raw);
  if (condition === null) return null;
  return {
    condition,
    status: goalStatusOrDefault(raw?.status),
    createdAt: numberOr(raw?.createdAt, Date.now()),
    evals: numberOr(raw?.evals, 0),
    maxTurns: numberOr(raw?.maxTurns, 0),
    ...optionalGoalFields(raw),
  };
}

/** Pre-facade goal state, read only as a migration source. New writes never
 *  target this file; canonical state is coordinate state. */
function readLegacyGoal(dir: string, session: string): GoalRecord | null {
  const path = goalPath(dir, session);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- goalPath is bro's own legacy goal-state path inside the git common dir; existence probe only
  if (path === null || !existsSync(path)) {
    return null;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned legacy goal-state path; only bro writes it
    return parseGoalRecord(JSON.parse(readFileSync(path, 'utf8')) as Partial<GoalRecord>);
  } catch {
    return null;
  }
}

const GOAL_STATE_DIMENSION = 'bro.work.goal.v1';
interface CoordinateGoalState {
  goal: GoalRecord | null;
  gateId?: string;
}

function coordinateStoreRoot(dir: string): string | null {
  const root = goalDir(dir);
  return root === null ? null : join(root, 'coordinate-store');
}

function goalCoordinate(dir: string): ReturnType<typeof createCoordinateFacade> {
  const storeRoot = coordinateStoreRoot(dir);
  if (storeRoot === null) {
    throw new Error('not inside a git worktree — goal state needs the common git dir');
  }
  // Goal state is repository-scoped even when BEADS_DIR points at a shared
  // task store. The facade still owns every state/gate operation; this root
  // only supplies the same repository boundary the legacy files had.
  return createCoordinateFacade({ cwd: dir, beadsDir: storeRoot });
}

function goalActor(session: string): { kind: 'agent'; id: string; session: string } {
  return { kind: 'agent', id: `goal-${session}`, session };
}

function parseCoordinateGoalState(raw: unknown): CoordinateGoalState {
  if (raw === null) return { goal: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { goal: null };
  const row = raw as Record<string, unknown>;
  // Current rows wrap the public record with the completion gate id. A plain
  // GoalRecord is accepted as the pilot's first canonical shape so early
  // migration rows remain readable; new writes always use the envelope.
  if (Object.hasOwn(row, 'goal')) {
    const gateId = typeof row.gateId === 'string' && row.gateId !== '' ? row.gateId : undefined;
    return {
      goal: parseGoalRecord(row.goal as Partial<GoalRecord> | null),
      ...(gateId !== undefined ? { gateId } : {}),
    };
  }
  return { goal: parseGoalRecord(row as Partial<GoalRecord>) };
}

function reconcileTerminalGoalGate(dir: string, session: string, state: CoordinateGoalState): void {
  if (state.goal === null || state.gateId === undefined) return;
  if (!terminalGoalStatus(state.goal.status)) return;
  transitionGoalGate(dir, session, state.gateId, state.goal.status);
}

function readCoordinateGoalState(dir: string, session: string): CoordinateGoalState {
  const storeRoot = coordinateStoreRoot(dir);
  // A bare status read must not create repository coordination state as a
  // side effect. Once a writer has created the root, reads stay typed.
  if (storeRoot === null) return { goal: null };
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- coordinateStoreRoot is bro's own repo-scoped goal store path; existence probe only
  if (!existsSync(storeRoot)) {
    // Composition validates the lock binding without issuing a storage op;
    // constructing the implementation itself creates no repository state.
    void goalCoordinate(dir);
    return { goal: null };
  }
  const result = goalCoordinate(dir).commandSync({
    op: 'state.get',
    dimension: GOAL_STATE_DIMENSION,
    key: session,
    actor: goalActor(session),
  });
  if (result.status === 'error') {
    if (result.error.code === 'not_found') return { goal: null };
    throw new Error(`goal coordinate state unavailable: ${result.error.message}`);
  }
  const state = parseCoordinateGoalState(result.value.value);
  // state and gate lifecycle are separate facade operations. If a crash
  // lands between a terminal state write and its transition, the next typed
  // read converges the durable gate instead of leaving it pending forever.
  reconcileTerminalGoalGate(dir, session, state);
  return state;
}

function writeCoordinateGoalState(dir: string, session: string, state: CoordinateGoalState): void {
  const result = goalCoordinate(dir).commandSync({
    op: 'state.put',
    dimension: GOAL_STATE_DIMENSION,
    key: session,
    value:
      state.goal === null
        ? null
        : {
            goal: state.goal,
            ...(state.gateId !== undefined ? { gateId: state.gateId } : {}),
          },
    actor: goalActor(session),
  });
  if (result.status === 'error') {
    throw new Error(`goal coordinate state write failed: ${result.error.message}`);
  }
}

function gateStatus(
  dir: string,
  session: string,
  gateId: string
): 'pending' | 'satisfied' | 'failed' | 'cancelled' | 'missing' {
  const result = goalCoordinate(dir).commandSync({
    op: 'gate.check',
    id: gateId,
    actor: goalActor(session),
  });
  if (result.status === 'error') {
    if (result.error.code === 'not_found') return 'missing';
    throw new Error(`goal completion gate unavailable: ${result.error.message}`);
  }
  return result.value.status;
}

function createGoalGate(
  dir: string,
  session: string,
  goal: GoalRecord,
  priorGateId: string | undefined
): string {
  const result = goalCoordinate(dir).commandSync({
    op: 'gate.create',
    kind: 'human',
    target: {},
    actor: goalActor(session),
    // The lineage seed makes retry/migration copies idempotent while a
    // resumed/replaced goal after a terminal gate receives a fresh pending
    // gate instead of replaying the terminal idempotency hit.
    idempotencyKey: `bro.work.goal.v1:${session}:${goal.createdAt}:${priorGateId ?? 'initial'}`,
  });
  if (result.status === 'error') {
    throw new Error(`goal completion gate create failed: ${result.error.message}`);
  }
  return result.value.id;
}

/** Active/paused goals have one pending human-completion gate. Terminal
 *  gates are immutable, so a replacement goal after resolution receives a
 *  fresh gate rather than reopening the old one. */
function ensureGoalGate(
  dir: string,
  session: string,
  goal: GoalRecord,
  gateId: string | undefined
): string {
  if (gateId !== undefined && gateStatus(dir, session, gateId) === 'pending') return gateId;
  return createGoalGate(dir, session, goal, gateId);
}

function transitionGoalGate(
  dir: string,
  session: string,
  gateId: string,
  status: GoalStatus
): void {
  if (gateStatus(dir, session, gateId) !== 'pending') return;
  const op =
    status === 'achieved'
      ? 'gate.satisfy'
      : status === 'impossible' || status === 'budget'
        ? 'gate.fail'
        : 'gate.cancel';
  const result = goalCoordinate(dir).commandSync({
    op,
    id: gateId,
    actor: goalActor(session),
    reason: `goal ${status}`,
  });
  if (result.status === 'error' && result.error.code !== 'conflict') {
    throw new Error(`goal completion gate transition failed: ${result.error.message}`);
  }
}

function terminalGoalStatus(status: GoalStatus): boolean {
  return (
    status === 'achieved' || status === 'impossible' || status === 'budget' || status === 'cleared'
  );
}

function writeCanonicalGoal(dir: string, session: string, goal: GoalRecord): void {
  const prior = readCoordinateGoalState(dir, session);
  const gateId =
    goal.status === 'active' || goal.status === 'paused'
      ? ensureGoalGate(dir, session, goal, prior.gateId)
      : prior.gateId;
  writeCoordinateGoalState(dir, session, {
    goal,
    ...(gateId !== undefined ? { gateId } : {}),
  });
  if (gateId !== undefined && terminalGoalStatus(goal.status)) {
    transitionGoalGate(dir, session, gateId, goal.status);
  }
}

function readCoordinateGoal(dir: string, session: string): GoalRecord | null {
  return readCoordinateGoalState(dir, session).goal;
}

/** Coordinate v1 has state.put/get but no state.delete. A JSON null row is
 *  the pilot's explicit tombstone for consumed seed state; user-visible goal
 *  resolution still writes its normal terminal GoalRecord. */
function clearCoordinateGoal(dir: string, session: string): void {
  const prior = readCoordinateGoalState(dir, session);
  // Transition before tombstoning: if this operation fails, the seed remains
  // available for a retry instead of losing the only gate id needed for
  // recovery. Terminal transition is idempotent through the gate lifecycle.
  if (prior.gateId !== undefined) {
    transitionGoalGate(dir, session, prior.gateId, 'cleared');
  }
  writeCoordinateGoalState(dir, session, { goal: null });
}

function removeLegacyGoal(dir: string, session: string): void {
  const path = goalPath(dir, session);
  if (path !== null) {
    rmSync(path, { force: true });
  }
}

function migrateLegacyGoal(dir: string, session: string): GoalRecord | null {
  const legacy = readLegacyGoal(dir, session);
  if (legacy === null) return null;
  // Migration is a write, so it joins the same re-entrant goal critical
  // section as set/pause/clear/eval. Re-read inside the lock: a completed
  // concurrent writer may already have retired the file, and must not be
  // overwritten by the stale record observed before locking.
  return withGoalLock(dir, session, () => {
    const current = readLegacyGoal(dir, session);
    if (current === null) return null;
    writeCanonicalGoal(dir, session, current);
    removeLegacyGoal(dir, session);
    return current;
  });
}

export function readGoal(dir: string, session: string): GoalRecord | null {
  if (goalDir(dir) === null) return null;
  // A legacy file is always migration input, even when canonical state
  // already exists: a concurrently running pre-migration bro can still write
  // one. Importing and retiring it preserves downgrade/interop truth without
  // letting the file remain a second writable store.
  const migrated = migrateLegacyGoal(dir, session);
  return migrated ?? readCoordinateGoal(dir, session);
}

function writeGoal(dir: string, session: string, goal: GoalRecord): void {
  if (goalDir(dir) === null) {
    throw new Error('not inside a git worktree — goal state needs the common git dir');
  }
  writeCanonicalGoal(dir, session, goal);
  removeLegacyGoal(dir, session);
}

/** This session's goal — materializing the repo seed when no session
 *  record exists yet (the seed is a template, not shared mutable state:
 *  every session gets its own eval counter). */
export function sessionGoal(dir: string, sessionId: string): GoalRecord | null {
  const own = readGoal(dir, sessionId);
  if (own !== null || sessionId === SEED) {
    return own;
  }
  const seed = readGoal(dir, SEED);
  if (seed !== null && sessionId !== '') {
    try {
      writeGoal(dir, sessionId, {
        ...seed,
        evals: 0,
        lastVerdict: undefined,
        lastReason: undefined,
        resolvedAt: undefined,
      });
      clearCoordinateGoal(dir, SEED);
      removeLegacyGoal(dir, SEED);
      return sessionGoal(dir, sessionId);
    } catch {
      // a failed materialization still serves the seed read-only —
      // the next session retries the copy
      return seed;
    }
  }
  return seed;
}

function goalConfig(dir: string): GoalConfig {
  try {
    return (loadConfig(dir, { goal: goalSection }) as Record<string, unknown>).goal as GoalConfig;
  } catch {
    return { maxTurns: 25, judge: true };
  }
}

function fmtAge(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) {
    return 'just now';
  }
  if (m < 60) {
    return `${m}m`;
  }
  return `${Math.round(m / 60)}h`;
}

/** One-line status — the CLI's `bro goal` readout and the hook's
 *  session-start rehydration share it. */
export function goalStatusLine(goal: GoalRecord): string {
  const budget = goal.maxTurns > 0 ? `${goal.evals}/${goal.maxTurns}` : `${goal.evals}`;
  // a blocked verdict pauses the goal — the tail is the only place the
  // pause carries its reason, so paused+blocked renders it too (every
  // other paused cause is the operator's own verb, needing no reminder)
  const tail =
    goal.lastVerdict !== undefined &&
    (goal.status === 'active' || (goal.status === 'paused' && goal.lastVerdict === 'blocked'))
      ? ` · last: ${goal.lastVerdict}${goal.lastReason ? ` — ${goal.lastReason}` : ''}`
      : '';
  return `goal [${goal.status} · ${fmtAge(Date.now() - goal.createdAt)} · turns ${budget}]: "${goal.condition}"${tail}`;
}

/** The verdict application — one branch per outcome, every terminal
 *  branch writes a resolved/paused status and names the way back.
 *  Extracted so finishEval stays a sequencing shell (recheck → journal
 *  → apply) instead of owning five outcome branches. */
function applyVerdict(dir: string, sessionId: string, fresh: GoalRecord, choice: string): string[] {
  if (choice === 'met') {
    fresh.status = 'achieved';
    fresh.resolvedAt = Date.now();
    writeGoal(dir, sessionId, fresh);
    return [`◎ goal met: "${fresh.condition}" (${fresh.evals} turns) — cleared`];
  }
  if (choice === 'impossible') {
    fresh.status = 'impossible';
    fresh.resolvedAt = Date.now();
    writeGoal(dir, sessionId, fresh);
    return [
      `goal judged impossible: "${fresh.condition}" — cleared; ` +
        'report the blocker or set a new goal',
    ];
  }
  if (choice === 'blocked') {
    // paused, not cleared — the goal is still real, the agency is not
    // ours. A paused goal stays silent, so the stop loop dies here;
    // the human clears the blocker and `bro goal resume` re-arms.
    fresh.status = 'paused';
    writeGoal(dir, sessionId, fresh);
    return [
      `goal blocked on external action: "${fresh.condition}" — paused after ` +
        `${fresh.evals} turns; \`bro goal resume\` continues when the blocker ` +
        'clears, `bro goal clear` drops it',
    ];
  }
  if (fresh.maxTurns > 0 && fresh.evals >= fresh.maxTurns) {
    fresh.status = 'budget';
    fresh.resolvedAt = Date.now();
    writeGoal(dir, sessionId, fresh);
    return [
      `goal turn budget reached (${fresh.evals}/${fresh.maxTurns}): "${fresh.condition}" ` +
        '— paused; `bro goal resume` continues, `bro goal clear` drops it',
    ];
  }
  writeGoal(dir, sessionId, fresh);
  return [
    `goal turn ${fresh.evals}${fresh.maxTurns > 0 ? `/${fresh.maxTurns}` : ''} — not yet met: ` +
      `"${fresh.condition}" — keep going (\`bro goal clear\` resolves it)`,
  ];
}

/** The verdict question — one static schema, extracted so the eval
 *  reads as sequencing rather than payload construction. */
const VERDICT_QUESTION = {
  verdict: {
    type: 'choice' as const,
    instructions:
      'An agent session is working toward this completion condition. Judge the ' +
      'conversation evidence (tool trace) against it. "met" = the condition is ' +
      'demonstrably satisfied by surfaced evidence (test output, clean tree, landed ' +
      'artifact) — belief is not evidence. "not_met" = still reachable by the agent, ' +
      'work continues. "impossible" = no defensible path remains under current limits. ' +
      '"blocked" = every remaining step needs a human or external action (an approval, ' +
      'a merge the agent may not perform, a secret regeneration, an outage) — reachability ' +
      'is not in question, agency is. blocked is never the lazy verdict: if any code, ' +
      'test, or message the agent can still write would advance the goal, it is not_met.',
    criteria: {
      met: 'condition satisfied by concrete evidence in the trace',
      not_met: 'evidence absent or incomplete but the agent can still act',
      impossible: 'the condition can never be satisfied — blocker named',
      blocked: 'no agent action can advance the goal — the blocker is external, named',
    },
  },
};

type JudgeRunResult = Awaited<ReturnType<ReturnType<typeof judgeFacade>['decide']>>;

/** The eval's write half — recheck under the goal lock, journal,
 *  apply. Top-level (never a closure) so no parent function accumulates
 *  its branches: the decide() round-trip is async, and a
 *  pause/clear/replace landing mid-eval must be seen, never clobbered
 *  back to active. */
function finishGoalEval(
  dir: string,
  sessionId: string,
  goal: GoalRecord,
  res: JudgeRunResult,
  choice: string
): string[] {
  const fresh = sessionGoal(dir, sessionId);
  if (fresh === null || fresh.createdAt !== goal.createdAt || fresh.status !== 'active') {
    return [];
  }
  fresh.lastVerdict = choice as GoalRecord['lastVerdict'];
  fresh.evals += 1;
  try {
    appendRow(dir, {
      ts: new Date().toISOString(),
      kind: 'goal-verdict',
      subject: { threadId: sessionId || undefined },
      questions: {},
      answers: res.answers,
      model: res.model,
      latencyMs: res.latencyMs,
      ...(res.lowConfidence.length > 0 ? { lowConfidence: res.lowConfidence } : {}),
    });
  } catch {
    // the journal is a nicety, not the verdict
  }
  return applyVerdict(dir, sessionId, fresh, choice);
}

/** The judged eval — decide once per stop, then serialize the write
 *  under the session's goal lock. Throws on any unverifiable step; the
 *  caller's fail-open owns the degradation. */
async function runGoalEval(
  dir: string,
  sessionId: string,
  goal: GoalRecord,
  evidence: { trace: string; context?: string | Promise<string | undefined> }
): Promise<string[]> {
  const res = await judgeFacade(dir).decide(
    {
      goal: goal.condition,
      // the trace journal is metadata (tool/command/paths/ok), not
      // output — the session context text carries the checkable
      // surface (bd state, gate, tree) the verdict needs
      trace: evidence.trace.slice(-8000),
      context: (await evidence.context)?.slice(-8000),
    },
    VERDICT_QUESTION
  );
  const answer = res.answers.verdict as JudgeAnswer | undefined;
  if (answer === undefined || answer.type !== 'choice' || res.lowConfidence.includes('verdict')) {
    throw new Error('no confident verdict');
  }
  const finish = (): string[] => finishGoalEval(dir, sessionId, goal, res, answer.choice);
  const lock = goalLock(dir, sessionId);
  // waitMs 0 — the stop hook may not stall its host on a held lock;
  // contention throws and the caller's fail-open degrades to the verify line
  return lock === null
    ? finish()
    : withFileLock(lock, finish, { waitMs: 0, label: 'goal eval lock' });
}

/** The stop-hook evaluation — returns context lines, never a block.
 *  With the judge resolvable it asks once per stop: met clears the
 *  goal, impossible clears it, not_met spends a turn of the budget.
 *  Anything unverifiable degrades to the plain reminder — a wedged
 *  judge must never stall a session. */
export async function goalStopLines(
  dir: string,
  sessionId: string,
  evidence: { trace: string; context?: string | Promise<string | undefined> }
): Promise<string[]> {
  const goal = sessionGoal(dir, sessionId);
  if (goal === null) {
    return [];
  }
  // A paused goal stays silent: any per-stop context re-wakes the host,
  // so a reminder here turns an idle wait into an unbounded turn loop.
  if (goal.status !== 'active') {
    return [];
  }
  const cfg = goalConfig(dir);
  const jcfg = judgeConfig(dir).judge;
  // provider-mode AND legacy connector-mode judge configs both resolve
  // through judgeFacade — a facade that cannot actually serve throws in
  // decide() and lands in the fail-open reminder below
  const judged = cfg.judge && jcfg.mode !== 'off' && sessionId !== '';
  if (!judged) {
    return [
      `goal: "${goal.condition}" — verify it before reporting done ` +
        '(`bro goal` shows status · `bro goal clear` resolves)',
    ];
  }
  try {
    return await runGoalEval(dir, sessionId, goal, evidence);
  } catch {
    // fail-open — but re-read first: a pause/clear that landed mid-eval
    // stays silent instead of re-waking the host
    const fresh = sessionGoal(dir, sessionId);
    if (fresh === null || fresh.status !== 'active') {
      return [];
    }
    return [
      `goal: "${fresh.condition}" — verify it before reporting done ` +
        '(`bro goal` shows status · `bro goal clear` resolves)',
    ];
  }
}

/** Session-start/post-compaction line — Claude's resume-restores-goal,
 *  from a file so it survives compaction and session death alike. */
export function goalContextLines(dir: string, sessionId: string): string[] {
  const goal = sessionId !== '' ? sessionGoal(dir, sessionId) : readGoal(dir, SEED);
  if (goal === null || (goal.status !== 'active' && goal.status !== 'paused')) {
    return [];
  }
  return [goalStatusLine(goal)];
}

// --- CLI -----------------------------------------------------------------------

function sessionFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  for (const k of SESSION_ENV) {
    // eslint-disable-next-line security/detect-object-injection -- k iterates the constant SESSION_ENV allowlist, never external input
    const v = env[k]?.trim();
    if (v) {
      return v;
    }
  }
  return undefined;
}

const CLEAR_ALIASES = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

interface GoalArgs {
  /** --session > env > undefined (repo seed target). */
  session?: string;
  /** --turns override — undefined keeps the config default. */
  turns?: number;
  asJson: boolean;
  /** Non-flag argv after consuming --session/--turns values. */
  positional: string[];
  /** When true, tail after -- must be treated verbatim (no verb dispatch). */
  verbatim: boolean;
}

function parseGoalArgs(argv: string[]): GoalArgs {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const tail = sep === -1 ? [] : argv.slice(sep + 1);

  const si = head.indexOf('--session');
  const ti = head.indexOf('--turns');
  const flagValue = (i: number, flag: string): string => {
    const v = head[i + 1] as string | undefined;
    if (v === undefined || v.startsWith('--')) {
      console.error(`error: ${flag} requires a value`);
      process.exit(2);
    }
    return v;
  };
  let turns: number | undefined;
  if (ti >= 0) {
    const n = Number(flagValue(ti, '--turns'));
    if (!Number.isInteger(n) || n < 0) {
      console.error(
        `error: --turns expects a non-negative integer — got ${JSON.stringify(head[ti + 1])}`
      );
      process.exit(2);
    }
    turns = n;
  }
  const valueIdx = new Set([si, ti].filter(i => i >= 0).map(i => i + 1));
  const verbatim = tail.length > 0;
  return {
    session: si >= 0 ? flagValue(si, '--session') : sessionFromEnv(process.env),
    turns,
    asJson: head.includes('--json'),
    positional: verbatim
      ? [...head.filter((a, i) => !a.startsWith('--') && !valueIdx.has(i)), ...tail]
      : head.filter((a, i) => !a.startsWith('--') && !valueIdx.has(i)),
    verbatim,
  };
}

function printStatus(goal: GoalRecord | null, session: string, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify({ session, goal }, null, 2));
    return;
  }
  console.log(goal === null ? 'no goal set' : goalStatusLine(goal));
}

function report(target: string, goal: GoalRecord, asJson: boolean, text: string): void {
  if (asJson) {
    console.log(JSON.stringify({ session: target, goal }, null, 2));
    return;
  }
  console.log(text);
}

function clearGoal(dir: string, target: string, goal: GoalRecord | null, asJson: boolean): void {
  if (goal === null) {
    console.log('No goal set');
    return;
  }
  goal.status = 'cleared';
  goal.resolvedAt = Date.now();
  writeGoal(dir, target, goal);
  report(target, goal, asJson, `Goal cleared: ${goal.condition}`);
}

function pauseResumeGoal(
  dir: string,
  target: string,
  verb: 'pause' | 'resume',
  goal: GoalRecord | null,
  asJson: boolean
): void {
  if (goal === null) {
    console.log('No goal set');
    return;
  }
  goal.status = verb === 'pause' ? 'paused' : 'active';
  if (verb === 'resume') {
    goal.evals = 0;
    goal.resolvedAt = undefined;
  }
  writeGoal(dir, target, goal);
  report(target, goal, asJson, `goal ${verb}d: "${goal.condition}"`);
}

function setGoal(
  dir: string,
  target: string,
  condition: string,
  turns: number | undefined,
  asJson: boolean
): void {
  if (condition.length > 4000) {
    console.error('error: goal condition is capped at 4000 characters');
    process.exit(2);
  }
  const goal: GoalRecord = {
    condition,
    status: 'active',
    createdAt: Date.now(),
    evals: 0,
    maxTurns: turns ?? goalConfig(dir).maxTurns,
  };
  withGoalLock(dir, target, () => writeGoal(dir, target, goal));
  report(
    target,
    goal,
    asJson,
    `goal set (${target === SEED ? 'repo — binds to next session' : `session ${target.slice(0, 12)}`}): ` +
      `"${condition}"${goal.maxTurns > 0 ? ` · ${goal.maxTurns} turns` : ''}`
  );
}

export function runGoalCommand(argv: string[]): void {
  if (hasHelpFlag(argv)) {
    printUsage(
      'usage: bro goal [<condition> | clear|pause|resume|status] [--session <id>] [--turns <n>] [--json]',
      0
    );
  }
  const dir = process.cwd();
  const { session, turns, asJson, positional, verbatim } = parseGoalArgs(argv);
  const target = session ?? SEED;
  const verb = positional[0] as string | undefined;
  // a session-scoped verb binds the session's materialized goal — the
  // seed is consumed, not left behind to re-seed the next session
  const verbGoal = () => (session === undefined ? readGoal(dir, SEED) : sessionGoal(dir, target));

  if (!verbatim && verb !== undefined && CLEAR_ALIASES.has(verb)) {
    withGoalLock(dir, target, () => clearGoal(dir, target, verbGoal(), asJson));
    return;
  }
  if (!verbatim && (verb === 'pause' || verb === 'resume')) {
    withGoalLock(dir, target, () => pauseResumeGoal(dir, target, verb, verbGoal(), asJson));
    return;
  }
  // `set` is the natural verb users reach for (`bro goal set "…"`,
  // `bro work goal set …`) — there is no set subcommand, but treating
  // the word as condition text silently corrupts the goal: the record
  // then reads "set <condition>" forever. Strip it as a no-op verb.
  const positionals = !verbatim && verb === 'set' ? positional.slice(1) : positional;
  const condition = positionals.join(' ');
  // no usable condition text (no positional, `goal -- ""`, whitespace
  // only) is the status path — writing an empty record would report
  // "goal set" for a condition readGoal then rejects
  if (condition.trim() === '' || (!verbatim && verb === 'status')) {
    printStatus(verbGoal(), target, asJson);
    return;
  }
  setGoal(dir, target, condition, turns, asJson);
}
