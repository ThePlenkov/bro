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
 * State: `<git-common-dir>/bro/hooks/goal/<session>.json` — a `goal/`
 * SUBDIR of the hooks state dir, never flat: readArmed scans
 * `<session>.*` files as gate aspects, so a flat `<session>.goal` would
 * arm a phantom aspect on every goal write (same rule as hinted/,
 * trace/, perf/).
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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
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

export function readGoal(dir: string, session: string): GoalRecord | null {
  const path = goalPath(dir, session);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- goalPath is bro's own goal-state path inside the git common dir; existence probe only
  if (path === null || !existsSync(path)) {
    return null;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned goal-state path; only bro writes it
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<GoalRecord>;
    if (typeof raw.condition !== 'string' || raw.condition === '') {
      return null;
    }
    return {
      condition: raw.condition,
      status: (typeof raw.status === 'string' ? raw.status : 'active') as GoalStatus,
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
      evals: typeof raw.evals === 'number' ? raw.evals : 0,
      maxTurns: typeof raw.maxTurns === 'number' ? raw.maxTurns : 0,
      ...(raw.lastVerdict !== undefined ? { lastVerdict: raw.lastVerdict } : {}),
      ...(raw.lastReason !== undefined ? { lastReason: raw.lastReason } : {}),
      ...(raw.resolvedAt !== undefined ? { resolvedAt: raw.resolvedAt } : {}),
    };
  } catch {
    return null;
  }
}

function writeGoal(dir: string, session: string, goal: GoalRecord): void {
  const path = goalPath(dir, session);
  const parent = goalDir(dir);
  if (path === null || parent === null) {
    throw new Error('not inside a git worktree — goal state needs the common git dir');
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- bro-owned goal-state dir inside the git common dir
  mkdirSync(parent, { recursive: true });
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same bro-owned goal-state path
  writeFileSync(path, `${JSON.stringify(goal, null, 2)}\n`, 'utf8');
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
      const seedPath = goalPath(dir, SEED);
      if (seedPath !== null) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- bro-owned seed path inside the git common dir
        rmSync(seedPath, { force: true });
      }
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
function applyVerdict(
  dir: string,
  sessionId: string,
  fresh: GoalRecord,
  choice: string
): string[] {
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
  return lock === null ? finish() : withFileLock(lock, finish, { waitMs: 0, label: 'goal eval lock' });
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
  const valueOf = (i: number, flag: string): string => {
    const v = head[i + 1] as string | undefined;
    if (v === undefined || v.startsWith('--')) {
      console.error(`error: ${flag} requires a value`);
      process.exit(2);
    }
    return v;
  };
  let turns: number | undefined;
  if (ti >= 0) {
    const n = Number(valueOf(ti, '--turns'));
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
    session: si >= 0 ? valueOf(si, '--session') : sessionFromEnv(process.env),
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
