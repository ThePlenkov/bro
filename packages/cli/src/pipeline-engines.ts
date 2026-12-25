/**
 * The production engine map for `bro pipeline run`
 * (specs/bro-qjji2.10.md §the production engine map).
 *
 * `@broject/pipeline` stays provider-agnostic — every host seam is
 * injected. This module is the CLI-side binder: it resolves the repo's
 * agent env (`loadAgentEnv`), the task store, the judge facade, the
 * fleet spawn boundary (`spawnStepAgent`), and the customer channels,
 * then binds all seven engine slots the contract formula uses. The
 * result is an `EngineMap` — or a `(dir) => EngineMap` factory — the
 * same shape `--engines <module>` loads, so an operator can replace the
 * WHOLE map (a real e2e runner, a different emit transport) without a
 * per-slot merge.
 *
 * Boundary honesty: seams with no production implementation yet bind an
 * adapter that refuses loudly rather than faking a verdict. Verify's
 * `e2e` is the minimal bound engine (BRO-21 S6): push guards plus the
 * AC rows' `test:` commands; anything else is `unverifiable`. The accept `emit`
 * transport is pipeline-emit.ts (bro-qjji2.11): customer-routed —
 * agent → the A2A session surface, user → notify/mailbox — idempotent
 * on the bundle's content key. The resume/wake path is bro-v0pvd.3's —
 * this map only serves FRESH `runPipeline` invocations.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type ExitGate,
  acquireMergeSlot,
  checkHistory,
  evaluateExitGate,
  fetchPrActState,
  gatePending,
  type PrActState,
  type PrStateCache,
  prStateCache,
  releaseMergeSlot,
  resolveLedger,
  slotOwnerProcess,
} from '@broject/act';
import {
  type AgentInfo,
  type AgentRegistryEntry,
  compareCodeUnits,
  type DecideResult,
  deriveProviderWalls,
  facade,
  type JudgeFacade,
  JudgeUnavailable,
  loadConfig,
  notifyDir,
  type ProviderEntry,
  ProviderSurfaceError,
  type ProviderWall,
  pidAlive,
  type PrTarget,
  type ReviewFacade,
  type ReviewThread,
  type RoutingTable,
  readAgentRegistry,
  reviewHost,
  type TaskStore,
  taskSpecFacade,
  taskStore,
  UnknownProviderError,
} from '@broject/core';
import { judgeConfig, judgeFacade } from '@broject/judge';
import { captureLessons, probeQuestion } from '@broject/learn';
import {
  type AcceptJudge,
  type ActGateObservation,
  type ActGatePrRef,
  acceptStage,
  actGateStage,
  boundE2eStage,
  type CaptureOutcome,
  captureStage,
  classifyStage,
  evaluateEvidence,
  type EngineMap,
  type EngineOutcome,
  type EngineResult,
  type EvidenceObservation,
  type FleetDeps,
  type FleetSpawnRequest,
  fileAnswerFeed,
  fileChannelRows,
  fileVerdictStore,
  type IntakeOutcome,
  intakeStage,
  isActGatePrRef,
  journaledActGatePr,
  type LandContext,
  pipelineDir,
  type PipelineContext,
  type PipelineRunView,
  replayJournalContext,
  type RetroReceipt,
  type ReviewDiff,
  reviewStage,
  routeStage,
  type StageCall,
  type StageProbe,
  shipEvidenceStage,
  stageDispatch,
  taskBacklog,
  workStage,
} from '@broject/pipeline';
import {
  type AgentConnectorEnv,
  fleetCapOf,
  fleetOccupancyFor,
  infoCause,
  infoLearn,
  infoProvenance,
  loadAgentEnv,
} from './agent-connectors.ts';
import { type StepSpawnRequest, spawnStepAgent } from './commands/agents.ts';
import { delegate, type DelegateRequest, type DelegateResult } from './commands/delegate.ts';
import { developWorkspace, shipConfigOf } from './develop-workspace.ts';
import { observeEvidence, prTargetFor } from './commands/ship-observe.ts';
import { pipelineEmit } from './pipeline-emit.ts';
import { childDriver, slicePrPublish, specFilePrepare, worktreePush } from './ship-drive.ts';
import { lazyHost, shipEngines, type TextTurn } from './ship-engines.ts';

/** The pipeline plane dir — where run journals, customer channels, and
 *  the formula sidecars live (`<git-common>/bro/pipeline`). Reused for
 *  the emit/retro idempotence sentinels; `null` outside a git repo (the
 *  run itself needs the plane, so a null here means the sentinel
 *  degrades to the mailbox's own uniqueness — still safe). */
function pipelinePlaneDir(dir: string): string | null {
  return pipelineDir({ dir });
}

/** A JudgeFacade that resolves the real `judgeFacade(dir)` on first
 *  `decide` — building the engine map must not require a configured
 *  judge connector (a bare checkout still gets a runnable pipeline;
 *  only a stage that actually judges needs the backend). */
function lazyJudge(dir: string): JudgeFacade {
  let inner: JudgeFacade | undefined;
  const real = (): JudgeFacade => {
    inner ??= judgeFacade(dir);
    return inner;
  };
  return {
    decide: (state, questions) => real().decide(state, questions),
  };
}

// --- judge engine (classify / route / review) -------------------------------

/** The git seam review's `diff` reads — the worker's recorded worktree
 *  and the base/head the work stage journaled. Returns undefined when no
 *  worktree is on the ctx (review then judges without a diff — the
 *  stage's own contract for an absent artifact). */
function gitDiff(call: StageCall): ReviewDiff | undefined {
  const ctx = call.ctx;
  const work =
    typeof ctx.work === 'object' && ctx.work !== null
      ? (ctx.work as Record<string, unknown>)
      : undefined;
  const diffRec =
    typeof ctx.diff === 'object' && ctx.diff !== null
      ? (ctx.diff as Record<string, unknown>)
      : work !== undefined && typeof work.diff === 'object' && work.diff !== null
        ? (work.diff as Record<string, unknown>)
        : undefined;
  const worktree =
    (typeof ctx.worktree === 'string' ? ctx.worktree : undefined) ??
    (work !== undefined && typeof work.worktree === 'string' ? work.worktree : undefined) ??
    (diffRec !== undefined && typeof diffRec.worktree === 'string' ? diffRec.worktree : undefined);
  if (worktree === undefined || worktree === '') {
    return undefined;
  }
  const base =
    (diffRec !== undefined && typeof diffRec.base === 'string' ? diffRec.base : undefined) ??
    'HEAD~1';
  const head =
    (diffRec !== undefined && typeof diffRec.head === 'string' ? diffRec.head : undefined) ??
    'HEAD';
  const files =
    diffRec !== undefined && Array.isArray(diffRec.files)
      ? diffRec.files.filter((f): f is string => typeof f === 'string')
      : undefined;
  let diff = '';
  try {
    diff = execFileSync(
      'git', // NOSONAR — PATH lookup is the contract
      ['-C', worktree, 'diff', `${base}...${head}`],
      {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }
    );
  } catch {
    // an unresolvable ref range still yields the working diff — the
    // review judges what it can see rather than nothing
    try {
      diff = execFileSync(
        'git', // NOSONAR — PATH lookup is the contract
        ['-C', worktree, 'diff', 'HEAD'],
        {
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
        }
      );
    } catch {
      return undefined;
    }
  }
  return {
    diff,
    ...(files !== undefined ? { files } : {}),
    worktree,
    base,
    head,
  };
}

/** Build the `judge` engine handler — `stageDispatch` over the three
 *  judge-driven stages so classify/route/review share one bound
 *  handler with the safe recheck (spawn-like intents park, read intents
 *  re-fire bounded). `admitIntents` MUST be the same set the run's
 *  `admit` option got — stageDispatch's recheck consults it. */
function judgeEngine(
  dir: string,
  env: ReturnType<typeof loadAgentEnv>,
  store: ReturnType<typeof taskStore>,
  judge: JudgeFacade,
  admitIntents: readonly string[]
): EngineMap['judge'] {
  const backlog = taskBacklog(store);
  const routing: RoutingTable = env.fleet?.routing ?? {};
  const providers: Record<string, ProviderEntry> = env.providers ?? {};
  const occupancy = () => {
    const live = fleetOccupancyFor(dir, env);
    return { live, cap: fleetCapOf(env) };
  };
  const walls = (): ProviderWall[] =>
    deriveProviderWalls(readAgentRegistry(dir), Date.now(), env.providers);
  return stageDispatch(
    {
      classify: classifyStage({ judge, backlog }),
      route: routeStage({
        judge,
        backlog,
        routing,
        providers,
        occupancy,
        walls,
        probe: learnProbe(dir),
      }),
      review: reviewStage({ judge, backlog, routing, providers, diff: gitDiff, walls }),
    },
    admitIntents
  );
}

/** Adapter keeps the pipeline store-agnostic while production stages read
 * the same lesson store as `bro self learn probe`. */
function learnProbe(dir: string): StageProbe {
  return question => {
    const result = probeQuestion(question, { dir });
    return {
      question: result.question,
      hits: result.hits.map(hit => ({
        id: hit.lesson.id,
        lesson: hit.lesson.lesson,
        score: hit.score,
      })),
    };
  };
}

// --- intake engine ----------------------------------------------------------

/** The DoR judgment — a `judge.decide` choice over the spec's shape:
 *  `accepted` (ready), `questions` (needs customer input), or
 *  `declined` (fails requirements). The spec fingerprint + answer feed
 *  are intakeStage's own concern; this seam only returns the verdict. */
function intakeJudgment(judge: JudgeFacade) {
  return async (_call: StageCall, spec: { acceptance?: unknown[] }): Promise<IntakeOutcome> => {
    const state = {
      acceptanceCount: spec.acceptance?.length ?? 0,
      hasAcceptance: (spec.acceptance?.length ?? 0) > 0,
    };
    const res: DecideResult = await judge.decide(state, {
      dor: {
        type: 'choice',
        instructions:
          'Judge whether this work item is ready to enter the pipeline. ' +
          'Choose accepted when the spec is complete enough to execute, ' +
          'questions when it needs customer clarification first, declined ' +
          'when it fails requirements and should not proceed.',
        criteria: {
          accepted: 'the spec is complete — acceptance criteria present and unambiguous',
          questions: 'the spec needs customer answers before work can start',
          declined: 'the spec fails requirements — it should not be worked',
        },
      },
    });
    const answer = res.answers.dor;
    const choice = answer !== undefined && answer.type === 'choice' ? answer.choice : 'questions';
    if (choice === 'accepted') {
      return { verdict: 'accepted' };
    }
    if (choice === 'declined') {
      return { verdict: 'declined', feedback: 'the spec fails definition-of-ready' };
    }
    return {
      verdict: 'questions',
      questions: ['which acceptance criteria apply to this work?'],
    };
  };
}

// --- fleet engine (work) -----------------------------------------------------

/** Read the exit record for a registry entry — `<agents>/<agentId>.<runId>.exit`
 *  holds the worker's exit code; its presence means the spawn settled. */
function exitRecordFor(dir: string, entry: AgentRegistryEntry): { code?: number } | undefined {
  const common = gitCommonFor(dir);
  if (common === null) {
    return undefined;
  }
  const runId = entry.runId ?? entry.session_id;
  const name = `${entry.agentId}${runId !== undefined ? `.${runId}` : ''}.exit`;
  const file = join(common, 'bro', 'agents', name);
  if (!existsSync(file)) {
    return undefined;
  }
  try {
    const text = readFileSync(file, 'utf8').trim();
    const code = Number(text.split(/\s+/)[0]);
    return { code: Number.isFinite(code) ? code : undefined };
  } catch {
    return {};
  }
}

function gitCommonFor(dir: string): string | null {
  try {
    return execFileSync(
      'git', // NOSONAR — PATH lookup is the contract
      ['-C', dir, 'rev-parse', '--git-common-dir'],
      {
        encoding: 'utf8',
      }
    ).trim();
  } catch {
    return null;
  }
}

/** A connector-private string field riding the registry row untyped
 *  (spec bro-l8c4f — `worktree`/`log`/`stderrLog` are connector
 *  bookkeeping) — propagate it when it is a string, drop it honestly
 *  otherwise. The read goes through getOwnPropertyDescriptor: the
 *  registry is outside data, and computed-key access on it must not
 *  index the row directly (the computed-key boundary, CONTRIBUTING). */
const stringField = (raw: Record<string, unknown>, key: string): Record<string, string> => {
  const value = Object.getOwnPropertyDescriptor(raw, key)?.value;
  return typeof value === 'string' ? { [key]: value } : {};
};

/** The canonical absolute git common dir of `dir` — null outside a
 *  repository. `--git-common-dir` prints relative to the git process's
 *  cwd (the `-C` dir) for a plain checkout, absolute for a linked
 *  worktree, so resolve against the dir before the realpath. */
function commonDirOf(dir: string): string | null {
  try {
    const out = execFileSync(
      'git', // NOSONAR — PATH lookup is the contract
      ['-C', dir, 'rev-parse', '--git-common-dir'],
      { encoding: 'utf8' }
    ).trim();
    return realpathSync(resolve(dir, out));
  } catch {
    return null;
  }
}

/** The registry is worker-writable — a compromised or malicious worker
 *  naming a foreign checkout as its `worktree` would redirect verify's
 *  guard/test commands and the push seam into that directory. The
 *  recorded path is trusted only when it belongs to THIS repository:
 *  the same git common dir as the run dir (linked worktrees share it).
 *  A foreign or unverifiable path is dropped, never forwarded — verify
 *  then fails loud on the missing worktree with the push withheld,
 *  never running commands in an attacker-chosen directory (fail
 *  closed). */
function trustedWorktree(dir: string, wt: string | undefined): string | undefined {
  if (wt === undefined || !existsSync(wt)) {
    return undefined;
  }
  const mine = commonDirOf(dir);
  if (mine === null) {
    return undefined;
  }
  return commonDirOf(wt) === mine ? wt : undefined;
}

/** Synthesize the AgentInfo `observe` reports from the agent registry —
 *  the registry is keyed by molStep (= the pipeline item). State is
 *  derived conservatively: a recorded exit → 'exited', a live pid →
 *  'running', a fresh spawn-handoff → 'spawned', a dead pid with no
 *  exit record → 'lost'. The cause prefers the registry's harvested
 *  classification (rate_limited/quota/auth — the exit harvest's
 *  recorded truth) over the exit-code fallback (0 → 'ok', else
 *  'crash'). No entry → undefined (the
 *  spawn never landed → the runner's bounded re-fire). The mapping is
 *  FAITHFUL — every provenance/artifact field the registry carries
 *  reaches the journaled payload: the work stage's payloadFor journals
 *  `obs.worktree` for bound-e2e's guards, so dropping the registry's
 *  worktree here blocks every ship child at verify (bro-l42lx.15).
 *  Exported for the regression test. */
export function observeAgent(dir: string) {
  return (call: StageCall): AgentInfo | undefined => {
    const registry = readAgentRegistry(dir);
    const entry = registry[call.item] ?? Object.values(registry).find(e => e.agentId === call.item);
    if (entry === undefined) {
      return undefined;
    }
    const rec = exitRecordFor(dir, entry);
    // pid/pidStart ride the registry row but aren't on the public entry
    // type — read them defensively off the raw record
    const raw = entry as unknown as Record<string, unknown>;
    const pid = typeof raw.pid === 'number' ? raw.pid : undefined;
    const pidStart = typeof raw.pidStart === 'string' ? raw.pidStart : undefined;
    let state: AgentInfo['state'];
    let cause: AgentInfo['cause'];
    if (rec !== undefined) {
      state = 'exited';
      cause = rec.code === 0 ? 'ok' : 'crash';
    } else if (pid !== undefined && pidAlive(pid, pidStart)) {
      state = 'running';
    } else if (
      entry.spawnedAt !== undefined &&
      Date.now() - Date.parse(entry.spawnedAt) < 5 * 60 * 1000
    ) {
      state = 'spawned';
    } else {
      state = 'lost';
      cause = 'crash';
    }
    // the exit-harvest's classified cause (rate_limited/quota/auth —
    // spec bro-9eeld) outranks the exit-code fallback: it is the
    // entry's recorded truth, and a lost/unharvested death keeps the
    // conservative crash classification either way
    const harvested = infoCause(entry);
    const effectiveCause = harvested.cause ?? cause;
    const worktree = trustedWorktree(dir, stringField(raw, 'worktree').worktree);
    return {
      id: entry.agentId,
      molStep: call.item,
      backend: entry.backend,
      state,
      ...(entry.spawnedAt !== undefined ? { spawnedAt: entry.spawnedAt } : {}),
      ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...infoProvenance(entry),
      ...infoLearn(entry),
      ...(worktree !== undefined ? { worktree } : {}),
      ...stringField(raw, 'log'),
      ...stringField(raw, 'stderrLog'),
      ...(harvested.resetAt !== undefined ? { resetAt: harvested.resetAt } : {}),
      ...(effectiveCause !== undefined ? { cause: effectiveCause } : {}),
    };
  };
}

/** Adapt the work stage's FleetSpawnRequest onto spawnStepAgent's
 *  StepSpawnRequest. Every convergence field carries over: the fresh
 *  review-ahead work order, verify's fix-round notes, and pipeline
 *  provenance are part of the worker contract, not optional metadata. */
export function fleetStepRequest(req: FleetSpawnRequest): StepSpawnRequest {
  return {
    lane: req.lane,
    molStep: req.molStep,
    ...(req.provider !== undefined ? { provider: req.provider } : {}),
    ...(req.model !== undefined ? { model: req.model } : {}),
    ...(req.class !== undefined ? { class: req.class } : {}),
    ...(req.workOrder !== undefined ? { workOrder: req.workOrder } : {}),
    ...(req.notes !== undefined ? { notes: req.notes } : {}),
    ...(req.fixRound !== undefined ? { fixRound: req.fixRound } : {}),
    ...(req.pipeline !== undefined ? { pipeline: req.pipeline } : {}),
    claimRequired: true,
  };
}

/** Spawn through the fleet boundary; prompt composition is spawnStepAgent's. */
async function spawnWorker(
  dir: string,
  env: ReturnType<typeof loadAgentEnv>,
  _call: StageCall,
  req: FleetSpawnRequest
): Promise<AgentInfo> {
  return spawnStepAgent(dir, env, fleetStepRequest(req));
}

function fleetEngine(
  dir: string,
  env: ReturnType<typeof loadAgentEnv>,
  formulaName: string,
  formulaSha: string | undefined
): FleetDeps {
  return {
    spawn: (call, req) => spawnWorker(dir, env, call, req),
    observe: observeAgent(dir),
    pipeline: { formula: formulaName, ...(formulaSha !== undefined ? { formulaSha } : {}) },
    lane: 'batch',
  };
}

// --- accept engine -----------------------------------------------------------

/** The production emit transport (specs/bro-qjji2.11.md) — routes the
 *  evidence bundle to the run's customer channel: agent customers get
 *  the A2A surface (`sendSessionMessage` — session inbox + events
 *  record), user customers get the notify/mailbox broadcast. Dedup
 *  rides a content-scoped sentinel beside the pipeline plane so the
 *  stage's recheck re-emit never double-delivers and a post-rejection
 *  re-entry with fresh evidence still notifies. The transport itself
 *  lives in pipeline-emit.ts; this binds the seam. */
function acceptEngine(dir: string): EngineMap['accept'] {
  return acceptStage({
    emit: pipelineEmit({ dir }),
    verdictStore: fileVerdictStore(dir),
    delegate: { resolve: () => delegatedJudge(dir), channel: fileChannelRows(dir) },
  });
}

/** The judge a standing delegation asks (specs/BRO-21-ship.spec.md
 *  R3) — an explicit, requester-authorized decide, so `judge.mode`
 *  does not gate it; `judge.confidence` is the honor threshold. A
 *  judge with nothing configured (no connector, no provider) is
 *  unavailable — the accept gate hands the question back to the
 *  customer as `judge-unavailable`, never a silent default. A judge
 *  configured WRONG (an unknown provider, a provider without the
 *  call surface) is a project error, not an absence: it propagates
 *  so the command fails loud and the pending intent stays the resume
 *  anchor, instead of parking the run for a customer who cannot fix
 *  the config. Exported for the regression test. */
export function delegatedJudge(dir: string): AcceptJudge {
  try {
    return { judge: judgeFacade(dir), confidence: judgeConfig(dir).judge.confidence };
  } catch (e) {
    if (e instanceof UnknownProviderError || e instanceof ProviderSurfaceError) {
      throw e;
    }
    throw new JudgeUnavailable(`judge not configured: ${e instanceof Error ? e.message : e}`);
  }
}

// --- act-gate engine (merge) -------------------------------------------------

/** Defined non-empty string fields as object entries — sparse optional
 *  provenance without one conditional spread per field. */
function compactStrings(
  entries: readonly (readonly [string, string | undefined])[]
): Record<string, string> {
  const strings = entries.filter(
    (entry): entry is readonly [string, string] => typeof entry[1] === 'string'
  );
  return Object.fromEntries(strings.filter(([, value]) => value !== ''));
}

/** Positive counters as object entries — zero is the default and stays
 *  absent from the journaled gate read. */
function positiveNumbers(entries: readonly (readonly [string, number])[]): Record<string, number> {
  return Object.fromEntries(entries.filter(([, value]) => value > 0));
}

/** Bound one review thread's contribution to the scoped fix notes. The
 *  first comment is the thread's ask; the bounded single-line rendering
 *  keeps host output journal-sized without dropping short findings. */
const THREAD_TEXT_CHARS = 800;
const THREAD_LINES = 12;

/** ECMAScript whitespace, as data — host comment bodies are unbounded
 *  outside input, so no regex enters this normalization path. */
const SPACE_CHARS = [
  '\t',
  '\n',
  '\v',
  '\f',
  '\r',
  '\u00a0',
  '\u1680',
  '\u2000',
  '\u2001',
  '\u2002',
  '\u2003',
  '\u2004',
  '\u2005',
  '\u2006',
  '\u2007',
  '\u2008',
  '\u2009',
  '\u200a',
  '\u2028',
  '\u2029',
  '\u202f',
  '\u205f',
  '\u3000',
  '\ufeff',
] as const;

/** Collapse every whitespace run to one ASCII space: first normalize
 *  every whitespace code point to a plain space, then drop empty fields.
 *  Data-driven replacement keeps the scan linear without a regex. */
const singleLine = (text: string): string =>
  SPACE_CHARS.reduce((out, ch) => out.replaceAll(ch, ' '), text)
    .split(' ')
    .filter(word => word !== '')
    .join(' ');

const clipText = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

function threadComment(t: ReviewThread) {
  return t.comment ?? t.comments?.at(-1) ?? undefined;
}

function threadLocation(t: ReviewThread): string {
  const c = threadComment(t);
  if (c?.path === null || c?.path === undefined) return 'review thread';
  return c.line === null || c.line === undefined ? c.path : `${c.path}:${c.line}`;
}

function threadText(t: ReviewThread): string {
  const c = threadComment(t);
  const author = c?.author === undefined || c.author === '' ? 'reviewer' : c.author;
  // Bound before normalizing: host bodies are unbounded, and replacement
  // never expands text, so the normalized result stays inside the same cap.
  const body = singleLine(clipText(c?.body ?? '', THREAD_TEXT_CHARS));
  return `${threadLocation(t)} — ${author}: ${body === '' ? '(no comment text)' : body}`;
}

/** Unresolved threads as opaque fix-scope lines for the act-gate seam. */
export function unresolvedThreadLines(threads: readonly ReviewThread[]): string[] {
  const open = threads.filter(t => !t.resolved);
  const lines = open.slice(0, THREAD_LINES).map(threadText);
  const rest = open.length - lines.length;
  return rest > 0 ? [...lines, `… and ${rest} more unresolved review thread(s)`] : lines;
}

/** fetchPrActState + evaluateExitGate + gatePending normalized onto
 *  ActGateObservation — one snapshot, including the host's merge sha when
 *  the lifecycle is already MERGED. */
async function observeTarget(
  dir: string,
  facade: ReviewFacade,
  target: PrTarget,
  cache: PrStateCache | null
): Promise<ActGateObservation> {
  const act = loadConfig(dir).act;
  const state: PrActState = await fetchPrActState(facade, target, {
    ignoreChecks: act.ignoreChecks,
    selfCheck: act.selfCheck,
    checkHistory: checkHistory(dir),
    maxRounds: act.maxRounds,
    docsPaths: act.docsPaths,
    docsMaxRounds: act.docsMaxRounds,
    requireApproval: act.requireApproval,
    approvers: act.approvers,
    botPatterns: act.botPatterns,
    noteReviewers: act.noteReviewers,
    stateCache: cache,
    resolveLedger: resolveLedger(dir),
  });
  const gate: ExitGate = evaluateExitGate(state, { requireApproval: act.requireApproval });
  return {
    // uppercase normalization only — never a lifecycle substitution.
    // An unknown host state must survive into act-gate's validator,
    // where it fails loud; mapping it to OPEN could authorize a merge.
    state: state.state.toUpperCase(),
    ...compactStrings([
      ['headSha', state.headSha],
      ['mergeSha', state.mergeSha],
      ['url', state.url],
      ['mergedBy', state.mergedBy],
    ]),
    gate: {
      ok: gate.ok,
      settling: gatePending(state),
      ...(gate.blockers.length > 0 ? { blockers: gate.blockers } : {}),
      ...(state.openThreads > 0 ? { threads: unresolvedThreadLines(state.threads) } : {}),
      ...positiveNumbers([
        ['ciPending', state.ciPending],
        ['reviewersPending', state.reviewersPending],
        ['ciFailing', state.ciFailing],
        ['openThreads', state.openThreads],
      ]),
    },
  };
}

/** The act-state read — read-only and idempotent; undefined only when
 *  the ref names no resolvable PR. The review host resolves LAZILY on
 *  first probe — building the map must not require a configured review
 *  connector. */
function actGateObserver(
  dir: string,
  cache: PrStateCache | null = null,
  host: () => ReviewFacade = lazyHost(dir)
) {
  return async (pr: ActGatePrRef): Promise<ActGateObservation | undefined> => {
    const facade = host();
    const target = prTargetFor(facade, pr);
    return target === undefined ? undefined : observeTarget(dir, facade, target, cache);
  };
}

function actGateProbe(dir: string, host: () => ReviewFacade = lazyHost(dir)) {
  const observe = actGateObserver(dir, null, host);
  return async (_call: StageCall, pr: ActGatePrRef): Promise<ActGateObservation | undefined> =>
    observe(pr);
}

/** The pre-merge drift check inside the merge slot — the same discipline
 *  as `bro merge`'s fresh re-probe. READY means the same head is still
 *  open with a settled green gate; MERGED/CLOSED pass through as the
 *  terminal race answer; OPEN means the world moved and the merge must
 *  refuse loudly rather than land (or silently pend) an ungated state. */
function mergePreflight(fresh: ActGateObservation, headSha: string): string {
  if (fresh.state !== 'OPEN') {
    return fresh.state;
  }
  const gate = fresh.gate;
  return fresh.headSha === headSha && gate?.settling === false && gate.ok ? 'READY' : 'OPEN';
}

function requireMergeTarget(facade: ReviewFacade, pr: ActGatePrRef): PrTarget {
  const target = prTargetFor(facade, pr);
  if (target === undefined) {
    throw new Error(`act-gate: no PR target for ${JSON.stringify(pr)} — merge refused`);
  }
  return target;
}

/** A process-identified holder whose pid/start no longer name a live
 *  process on this host is a crashed owner, not contention. Release it
 *  with the holder token as the compare-and-release guard, then retry
 *  once; legacy/foreign/unverifiable holders stay plain contention. */
function reacquireAfterCrash(dir: string, slot: ReturnType<typeof acquireMergeSlot>) {
  if (slot.kind !== 'held') {
    return slot;
  }
  const owner = slotOwnerProcess(slot.holder);
  if (owner === undefined || pidAlive(owner.pid, owner.start)) {
    return slot;
  }
  releaseMergeSlot(dir, slot.holder);
  return acquireMergeSlot(dir);
}

/** Serialize the mutation in the shared merge slot; a held slot is a
 *  loud deferral, not a reason to land outside the critical section. */
async function withMergeSlot<T>(dir: string, merge: () => Promise<T>): Promise<T> {
  const slot = reacquireAfterCrash(dir, acquireMergeSlot(dir));
  if (slot.kind === 'held') {
    throw new Error(`act-gate: merge slot held by ${slot.holder} — merge deferred`);
  }
  try {
    return await merge();
  } finally {
    if (slot.kind === 'acquired') {
      releaseMergeSlot(dir);
    }
  }
}

function preflightAction(preflight: string, headSha: string): 'merge' | 'terminal' {
  if (preflight === 'OPEN') {
    throw new Error(
      `act-gate: gate state moved before the pinned merge on ${headSha} — merge refused`
    );
  }
  return preflight === 'READY' ? 'merge' : 'terminal';
}

/** Mutate through the review host, then drop the pre-mutation snapshot
 *  whether the host landed or refused — a wake must never settle from
 *  stale cache. */
async function mergeTarget(
  dir: string,
  facade: ReviewFacade,
  target: PrTarget,
  headSha: string
): Promise<string> {
  const preflight = mergePreflight(await observeTarget(dir, facade, target, null), headSha);
  if (preflightAction(preflight, headSha) === 'terminal') {
    // A terminal race is still a mutation boundary for the cached feed:
    // drop any pre-terminal OPEN snapshot before returning, or the wake
    // probe can keep reporting the PR open after this fresh proof.
    prStateCache(dir)?.invalidate(target);
    return preflight;
  }
  try {
    return await facade.mergePr(target, {
      method: 'squash',
      expectedHeadSha: headSha,
      deleteBranch: true,
      admin: false,
      // The pipeline gate owns every decision to mutate. A policy refusal
      // must come back as a refusal — arming host auto-merge would let a
      // later host-side landing outlive this gate's next evaluation.
      autoMerge: 'never',
    });
  } finally {
    prStateCache(dir)?.invalidate(target);
  }
}

/** The production pinned-merge seam — the review host's own mergePr
 *  primitive, never a blind auto-merge arm. It runs inside the merge
 *  slot, revalidates the exact evaluated head/gate, and merges with the
 *  same default squash strategy `bro merge` uses. A refusal throws: the
 *  pending gate intent is the honest crash marker a wake reports. */
function actGateMerge(dir: string, host: () => ReviewFacade) {
  return async (_call: StageCall, pr: ActGatePrRef, headSha: string): Promise<string> => {
    const facade = host();
    const target = requireMergeTarget(facade, pr);
    return withMergeSlot(dir, () => mergeTarget(dir, facade, target, headSha));
  };
}

/** The production `prSettled` wake probe. It reconstructs the exact
 *  journaled context the merge stage will resume into, resolves the same
 *  PR identity, and reads the same act gate. OPEN + `gatePending` is the
 *  only definite "keep waiting" answer; merged/closed, a settled gate, or
 *  a definitively unreadable/missing ref must re-enter recheck so the
 *  stage can journal its honest verdict or fail-closed park. */
export function productionPrSettled(dir: string) {
  const observe = actGateObserver(dir, prStateCache(dir));
  return async (view: PipelineRunView): Promise<boolean> => {
    const pr = journaledActGatePr(view.records);
    if (pr === undefined) {
      return true;
    }
    const obs = await observe(pr);
    if (obs === undefined) {
      return true;
    }
    return obs.state !== 'OPEN' || obs.gate?.settling !== true;
  };
}

function actGateEngine(dir: string): EngineMap['act-gate'] {
  const host = lazyHost(dir);
  return actGateStage({ probe: actGateProbe(dir, host), merge: actGateMerge(dir, host) });
}

// --- learn engine (capture) ---------------------------------------------------

/** captureLessons → CaptureOutcome. The report's plan carries the
 *  harvested/applied lesson counts; followups/skipped map through. */
function captureOutcome(report: ReturnType<typeof captureLessons>): CaptureOutcome {
  const plan = report.plan as {
    lessons?: number;
    applied?: number;
    skipped?: { origin: string; reason: string }[];
    followups?: string[];
  };
  const lessons = plan.applied ?? plan.lessons ?? 0;
  return {
    lessons,
    ...(plan.followups !== undefined ? { followups: plan.followups } : {}),
    ...(plan.skipped !== undefined ? { skipped: plan.skipped } : {}),
  };
}

/** The batched-retro intent — records that a retro SHOULD run for this
 *  landed item, never executes it (the spec forbids a per-item
 *  heavyweight retro inside the stage). The marker is a file the retro
 *  sweeper drains; captureStage only needs the receipt. */
function retroReceipt(dir: string, call: StageCall, _ctx: LandContext): RetroReceipt {
  const plane = pipelinePlaneDir(dir) ?? notifyDir(dir);
  const marker = join(plane, `.retro-${call.runId}-${call.item}`);
  try {
    writeFileSync(marker, `${call.item}\n${new Date().toISOString()}\n`);
  } catch {
    // best-effort — the receipt still reports the intent
  }
  return { batch: `retro-${call.item}` };
}

function learnEngine(dir: string): EngineMap['learn'] {
  return captureStage({
    capture: (_call, ctx) => captureOutcome(captureLessons({ dir })),
    retro: (call, ctx) => retroReceipt(dir, call, ctx),
  });
}

// --- the map -----------------------------------------------------------------

export interface ProductionEnginesOptions {
  /** the formula's name — stamped into fleet worker provenance. The
   *  CLI passes the loaded formula's identity; absent → 'pipeline'. */
  formula?: string;
  /** the formula's sha — same provenance channel. */
  formulaSha?: string;
  /** the run's admit-intent set — stageDispatch's recheck consults it;
   *  MUST match the admitIntents the run's RunOptions got. Defaults to
   *  the runner's DEFAULT_ADMIT_INTENTS (['spawn']). */
  admitIntents?: readonly string[];
  /** `bro ship --max-slices N` — incept's slice bound; absent reads
   *  as unbounded. */
  maxSlices?: number;
}

/** `(dir) => EngineMap` — the `--engines` module contract AND the
 *  `bro pipeline run` default. Binds all seven slots; provider seams
 *  resolve per-dir so one factory serves any checkout. */
export function engines(dir: string, opts: ProductionEnginesOptions = {}): EngineMap {
  const env = loadAgentEnv(dir);
  const store = taskStore(dir);
  const judge = lazyJudge(dir);
  const admitIntents = opts.admitIntents ?? ['spawn'];
  const formulaName = opts.formula ?? 'pipeline';
  const formulaSha = opts.formulaSha;
  return {
    judge: judgeEngine(dir, env, store, judge, admitIntents),
    intake: intakeStage({
      taskSpec: taskSpecFacade(store),
      answers: fileAnswerFeed(dir),
      intake: intakeJudgment(judge),
      probe: learnProbe(dir),
    }),
    fleet: workStage(fleetEngine(dir, env, formulaName, formulaSha)),
    e2e: verifyStageWithDir(dir),
    accept: acceptEngine(dir),
    'act-gate': actGateEngine(dir),
    evidence: shipEvidenceEngine(dir, store),
    learn: learnEngine(dir),
    ...shipEngines({
      dir,
      store,
      judge,
      delegated: () => delegatedJudge(dir),
      turn: shipAgentTurn(dir, env),
      host: lazyHost(dir),
      claims: () => facade('claims', { dir }).list(),
      // each slice's child contract run binds this same production map
      drive: childDriver(dir, f =>
        engines(dir, { formula: f.name, formulaSha: f.sha, admitIntents })
      ),
      ...(opts.maxSlices !== undefined ? { maxSlices: opts.maxSlices } : {}),
    }),
  };
}

type ShipDelegateTurn = (
  dir: string,
  env: AgentConnectorEnv,
  req: DelegateRequest
) => Promise<DelegateResult>;

/** spec-author's draft turn — one `bro fleet delegate --wait` turn on
 *  the routed pooled agent; a detached result is a contract break. The
 *  delegate seam is injectable so the config→request wiring is testable
 *  without spawning a provider. */
export function shipAgentTurn(
  dir: string,
  env: AgentConnectorEnv,
  delegateTurn: ShipDelegateTurn = delegate
): TextTurn {
  return async prompt => {
    const pin = shipConfigOf(dir).delegate;
    const r = await delegateTurn(dir, env, {
      prompt,
      mode: 'wait',
      ...(pin.provider !== undefined ? { provider: pin.provider } : {}),
      ...(pin.model !== undefined ? { model: pin.model } : {}),
      ...(pin.timeoutSec !== undefined ? { timeoutSec: pin.timeoutSec } : {}),
    });
    if (r.mode !== 'wait') throw new Error('ship: the spec draft turn did not run in wait mode');
    return r.text;
  };
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/** The validated merge identity of one landed fanout slice — the PR ref
 *  AND the exact merge commit the child landed. Evidence must check
 *  THIS sha: re-reading the host for it can answer with a stale or
 *  inconsistent commit. */
export interface LandedMergeIdentity {
  pr: ActGatePrRef;
  mergeSha?: string;
}

function fanoutLandingPr(landing: Record<string, unknown>): LandedMergeIdentity {
  if (!isActGatePrRef(landing.pr)) {
    throw new Error('evidence: a landed fanout slice carries malformed merge identity');
  }
  if (typeof landing.mergeSha !== 'string') {
    throw new Error('evidence: a landed fanout slice carries malformed merge identity');
  }
  if (landing.mergeSha === '') {
    throw new Error('evidence: a landed fanout slice carries malformed merge identity');
  }
  return { pr: landing.pr, mergeSha: landing.mergeSha };
}

/** A landed row's present landing, validated. Absent → undefined (the
 *  pre-bro-l42lx.27 journal shape); malformed → loud corruption. */
function validatedLanding(row: Record<string, unknown>): LandedMergeIdentity | undefined {
  const landing = asRecord(row.landing);
  return landing === undefined ? undefined : fanoutLandingPr(landing);
}

/** The single landed slice's merge identity in a develop payload.
 *  Several landed slices are NOT collapsed into one proof object — the
 *  current evidence report is single-commit shaped, so ambiguity
 *  resolves to no ref rather than proving the wrong merge. Every
 *  present landing is validated BEFORE the ambiguity rule applies, so
 *  a corrupt multi-slice journal fails loud instead of degrading into
 *  merely unverifiable; an absent landing stays honestly
 *  unverifiable. */
function fanoutLandedPr(ctx: PipelineContext): LandedMergeIdentity | undefined {
  const develop = asRecord(ctx.develop);
  const rows = develop?.slices;
  if (!Array.isArray(rows)) return undefined;
  const landed = rows
    .map(asRecord)
    .filter((r): r is Record<string, unknown> => r !== undefined)
    .filter(r => r.state === 'landed');
  const validated = landed.map(validatedLanding);
  if (landed.length !== 1) return undefined;
  return validated[0];
}

const isPrRefShape = (raw: unknown): raw is ActGatePrRef =>
  typeof raw === 'number' || typeof raw === 'string' || (typeof raw === 'object' && raw !== null);

/** The landed PR a ship run's evidence proves. A developed run's one
 *  landed slice wins first: its fanout-propagated identity carries the
 *  validated mergeSha, so evidence checks the exact commit the child
 *  landed. Flat `ctx.pr` is only the fast-path fallback — in a developed
 *  run it is the spec stage's documentation PR, never the evidence
 *  target, and it must not shadow (or substitute for) slice landing
 *  identity. */
export function landedPr(call: StageCall): LandedMergeIdentity | undefined {
  const landed = fanoutLandedPr(call.ctx);
  if (landed !== undefined) return landed;
  const develop = asRecord(call.ctx.develop);
  if (Array.isArray(develop?.slices)) return undefined;
  const work = call.ctx.work;
  const nested =
    typeof work === 'object' && work !== null ? (work as Record<string, unknown>).pr : undefined;
  const fast = call.ctx.pr ?? nested;
  return fast !== undefined && isPrRefShape(fast) ? { pr: fast } : undefined;
}

interface SpecPrLifecycle {
  state: 'not-applicable' | 'closed-superseded' | 'already-closed' | 'already-merged';
  pr: string;
  path: string;
  implementation_pr?: string;
}

interface SpecCarrierRef {
  link: string;
  path: string;
  target: PrTarget;
}

/** A non-empty string field, with the two rejection steps kept separate:
 *  outside journal data fails validation by shape first and content second. */
const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  return value === '' ? undefined : value;
};

/** The spec PR reference the spec stage journaled. Both link and path are
 *  required before lifecycle reconciliation applies; partial journal data is
 *  honestly not-applicable rather than a guessed close target. */
function specCarrierRef(host: ReviewFacade, call: StageCall): SpecCarrierRef | undefined {
  const scoped = asRecord(call.ctx.spec) ?? {};
  const link = nonEmptyString(scoped.pr ?? call.ctx.pr);
  if (link === undefined) return undefined;
  const path = nonEmptyString(scoped.path ?? call.ctx.path);
  if (path === undefined) return undefined;
  const target = host.parsePrRef(link);
  if (target === null) throw new Error(`ship evidence: malformed spec PR ref ${link}`);
  return { link, path, target };
}

/** The implementation PR evidence just proved, resolved onto the host's
 *  numeric target form. Ambiguous or malformed identity is a contract error:
 *  the spec lifecycle must never close against a guessed implementation. */
function implementationTargetFor(host: ReviewFacade, call: StageCall): PrTarget {
  const landed = landedPr(call);
  if (landed === undefined) throw new Error('ship evidence: no landed implementation PR identity');
  const implementation = prTargetFor(host, landed.pr);
  if (implementation === undefined) {
    throw new Error('ship evidence: malformed landed implementation PR identity');
  }
  return implementation;
}

function implementationFiles(host: ReviewFacade, implementation: PrTarget): string[] {
  const files = host.prFiles?.(implementation);
  if (files === undefined) {
    throw new Error('ship evidence: host cannot list implementation PR files');
  }
  return files;
}

/** The implementation must carry the exact spec path before slice 0 may be
 *  superseded; otherwise closing would repeat the dangling-spec failure. */
function assertImplementationCarriesSpec(
  host: ReviewFacade,
  implementation: PrTarget,
  path: string
): void {
  if (!implementationFiles(host, implementation).includes(path)) {
    throw new Error(`ship evidence: implementation PR does not carry ${path}`);
  }
}

const TERMINAL_SPEC_PR_STATE = new Map<string, SpecPrLifecycle['state']>([
  ['MERGED', 'already-merged'],
  ['CLOSED', 'already-closed'],
]);

function closeOpenSpecPr(host: ReviewFacade, target: PrTarget): void {
  if (host.closePr === undefined) throw new Error('ship evidence: host cannot close pull requests');
  host.closePr(target);
}

/** Terminal states are idempotent facts; anything else is treated as open and
 *  closed through the host capability. */
function specPrLifecycleState(host: ReviewFacade, target: PrTarget): SpecPrLifecycle['state'] {
  const terminal = TERMINAL_SPEC_PR_STATE.get(host.prMeta(target).state.toUpperCase());
  if (terminal !== undefined) return terminal;
  closeOpenSpecPr(host, target);
  return 'closed-superseded';
}

/** Close the slice-0 spec PR exactly once the implementation PR that
 *  evidence just proved carries the same spec path. Closing earlier
 *  would drop the contract before it lands; closing without checking
 *  the carrier would preserve the original dangling-spec failure under
 *  a tidier name. */
function closeSupersededSpecPr(host: ReviewFacade, call: StageCall): SpecPrLifecycle {
  const spec = specCarrierRef(host, call);
  if (spec === undefined) return { state: 'not-applicable', pr: '', path: '' };
  const implementation = implementationTargetFor(host, call);
  assertImplementationCarriesSpec(host, implementation, spec.path);
  return {
    state: specPrLifecycleState(host, spec.target),
    pr: spec.link,
    path: spec.path,
    implementation_pr: implementation.pr.toString(),
  };
}

function evidencePayloadWithLifecycle(result: EngineResult, lifecycle: SpecPrLifecycle): unknown {
  const payload = asRecord(result.payload) ?? {};
  return { ...payload, spec_pr_lifecycle: lifecycle };
}

const isEngineResult = (outcome: EngineOutcome | undefined): outcome is EngineResult =>
  typeof outcome === 'object' && outcome !== null && 'verdict' in outcome;

/** Evidence owns the deterministic spec-PR lifecycle: only a proven
 *  implementation merge may supersede slice 0, and the supersede fact is
 *  journaled in the evidence payload. A host/carrier failure throws —
 *  the evidence stage cannot honestly settle proven without resolving
 *  the lifecycle it owns. */
function withSpecPrLifecycle(
  inner: ReturnType<typeof shipEvidenceStage>,
  host: () => ReviewFacade
): ReturnType<typeof shipEvidenceStage> {
  const finish = (
    call: StageCall,
    outcome: EngineOutcome | undefined
  ): EngineOutcome | undefined => {
    if (!isEngineResult(outcome) || outcome.verdict !== 'proven') return outcome;
    const lifecycle = closeSupersededSpecPr(host(), call);
    return { ...outcome, payload: evidencePayloadWithLifecycle(outcome, lifecycle) };
  };
  const finishSettled = (call: StageCall, outcome: EngineOutcome): EngineOutcome => {
    const finished = finish(call, outcome);
    if (finished === undefined)
      throw new Error('ship evidence: invoke unexpectedly became unsettled');
    return finished;
  };
  return {
    invoke: async call => finishSettled(call, await inner.invoke(call)),
    ...(inner.recheck === undefined
      ? {}
      : { recheck: async (call: StageCall) => finish(call, await inner.recheck?.(call)) }),
  };
}

const evidenceRowKey = (r: { name: string; bucket?: string; state?: string }): string =>
  `${r.name}\0${r.bucket ?? ''}\0${r.state ?? ''}`;

/** The evidence wake probe's normalized world — the pure evaluator's
 *  pending/red/proven/unverifiable report over the exact landed commit,
 *  rows sorted so host ordering noise does not manufacture wakes. This
 *  is a wake signature input only; the stage recheck re-reads the world
 *  and owns every verdict. */
function evidenceWakeReport(dir: string, view: PipelineRunView): unknown {
  const ctx = replayJournalContext(view.records);
  const call = { runId: view.runId, item: view.item, ctx } as StageCall;
  const landed = landedPr(call);
  if (landed === undefined) return { landed: false };
  const rev = reviewHost(dir, loadConfig(dir).connectors);
  const target = prTargetFor(rev, landed.pr);
  if (target === undefined) return { landed: true, unresolved: landed.pr };
  const report = evaluateEvidence(observeEvidence(rev, target, landed.mergeSha).obs, {
    final: false,
  });
  return {
    ...report,
    rows: [...report.rows].sort((a, b) => compareCodeUnits(evidenceRowKey(a), evidenceRowKey(b))),
    reasons: [...report.reasons].sort(compareCodeUnits),
  };
}

/** The production evidence-state probe — a fresh read of the check
 *  report a pending evidence recheck would consume. The signature hashes
 *  the normalized report, so a check settling wakes immediately even
 *  though the recheck wrote no journal row. */
export function productionEvidenceState(dir: string) {
  return (view: PipelineRunView): unknown => evidenceWakeReport(dir, view);
}

/** The ship evidence engine (BRO-21 S7) — bound so the `bro review
 *  drive` tick's pipeline wake pass resumes a ship run parked on
 *  evidence: the landed PR's merge commit → its required checks; red
 *  files the P0 regression bead and asks fix-forward · revert · judge,
 *  answered through `bro pipeline answer`. The host resolves lazily. */
function shipEvidenceEngine(dir: string, store: TaskStore): EngineMap['evidence'] {
  let rev: ReviewFacade | undefined;
  const host = (): ReviewFacade => {
    rev ??= reviewHost(dir, loadConfig(dir).connectors);
    return rev;
  };
  const stage = shipEvidenceStage({
    probe: (call: StageCall): EvidenceObservation | undefined => {
      const landed = landedPr(call);
      const target = landed === undefined ? undefined : prTargetFor(host(), landed.pr);
      return target === undefined
        ? undefined
        : observeEvidence(host(), target, landed?.mergeSha).obs;
    },
    tasks: () => store,
    answers: fileAnswerFeed(dir),
    delegate: { resolve: () => delegatedJudge(dir), channel: fileChannelRows(dir) },
  });
  return withSpecPrLifecycle(stage, host);
}

/** The minimal bound e2e engine (BRO-21 S6) over THIS dir: the
 *  `ship.prePush` guards, then each AC's `test:` command, in the
 *  item's recorded worktree; an AC without a command is
 *  `unverifiable`, never a guessed verdict. A verified slice pushes
 *  through its hooks, and the pushed branch becomes the implementation
 *  PR in the same invocation (bro-blzlc) — the review host resolves
 *  lazily, so building the map never requires a configured connector,
 *  but a verified push on a host without PR creation fails loud. */
function verifyStageWithDir(dir: string): EngineMap['e2e'] {
  const ws = developWorkspace(dir);
  const store = taskStore(dir);
  let rev: ReviewFacade | undefined;
  const host = (): ReviewFacade => {
    rev ??= reviewHost(dir, loadConfig(dir).connectors);
    return rev;
  };
  return boundE2eStage({
    taskSpec: taskSpecFacade(store),
    run: ws.run,
    prePush: ws.prePush,
    push: worktreePush(),
    publish: slicePrPublish(host, call => store.get(call.item)?.title ?? call.item),
    prepare: specFilePrepare(),
    probe: learnProbe(dir),
  });
}
