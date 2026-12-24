/**
 * `bro ship` — post-merge proof harness (specs/BRO-21-ship.spec.md).
 *
 * Slice S1 ships the PR fast path: `bro ship <PR>` composes `bro merge`
 * (the pinned, act-gated landing — R8) and then the `evidence` stage,
 * which proves the landed commit green on its branch and writes the
 * proof bundle to `<git-common>/bro/ship/<run>/evidence.json`. Unknown
 * is never green (R9): a missing check, an unreachable host or an
 * exhausted wait reads `unverifiable`, and only `proven` exits 0.
 *
 * The run walks SHIP_STAGES from the target's entry stage; each stage is
 * one handler in STAGE_HANDLERS. Later slices (interview, spec-author,
 * incept, triage, fanout, develop) add their stage + handler and an
 * entry for their target form — the walker does not change.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CommandError,
  EXIT,
  ensureAuth,
  facade,
  hasHelpFlag,
  type MaybePromise,
  type PrMeta,
  type PrTarget,
  printUsage,
  type ReviewFacade,
  readPrivateFileSync,
  reviewHost,
} from '@broject/core';
import {
  type EvidenceReport,
  type EvidenceVerdict,
  evaluateEvidence,
  journalRecords,
  pipelineDir,
  readJournalFile,
  RUN_ID_RE,
} from '@broject/pipeline';
import { loadBroConfig } from '../plugins.ts';
import { gateLines } from './act-report.ts';
import { type MergeGateSnapshot, type MergeObserver, runMergeCycle } from './merge.ts';
import { type AbandonCliDeps, runShipAbandon } from './ship-abandon.ts';
import { classifyTarget, intentOnlyFlag, parseShipArgv } from './ship-args.ts';
import { type ShipConfig, shipSection } from './ship-config.ts';
import { runShipIntent } from './ship-intent.ts';
import { beadExists, intentDeps } from './ship-intent-deps.ts';
import { hostAbandonPrs, observeEvidence } from './ship-observe.ts';
import {
  claimRunDir,
  type EvidenceBundle,
  type GateSnapshot,
  listShipRuns,
  mintShipRunId,
  type RunRead,
  readEvidenceBundle,
  readShipRun,
  isShipRunId,
  SHIP_SCHEMA,
  SHIP_STAGES,
  type ShipRun,
  type ShipStage,
  type ShipVerdict,
  type SliceEvidence,
  shipRoot,
  type VerifyRow,
  writeJsonAtomic,
} from './ship-store.ts';

const USAGE = `Usage: bro ship <target> [--from <stage>] [--delegate judge[=<stage>,…]]
                         [--customer <id>] [--interactive|--orchestrated]
                         [--dry-run] [--max-slices N] [--json]
       bro ship status [<run>] [--json]
       bro ship abandon <run> --reason <text> [--json]

  <target>    free text or a bead id → interview; KEY-N → incept — one
              pipeline run under formulas/ship.pipeline.toml (interview →
              spec → incept → triage → develop → evidence → capture)
  --from      enter the ship formula at this stage instead
  --delegate  judge[=<stage>,…] — a customer-signed standing delegation:
              the judge settles those stages' questions (no human)
  --customer  the run's customer (else $BRO_CUSTOMER, else the bd actor)
  --interactive|--orchestrated
              default: interactive on a TTY, orchestrated otherwise
  --max-slices bound incept's slice count
  <PR>        a PR number or link — the fast path: merge (the act-gated
              bro merge cycle) → evidence (required checks green on the
              landed commit), proof bundle at <git-common>/bro/ship/<run>/
  --dry-run   print the resolved entry stage and stage plan; write nothing
  --json      one machine-readable line on stdout
  abandon     close the run's open ship:<run> beads and open PRs (their
              branches kept), leave merged PRs and the spec draft, and
              journal the run abandoned so no wake resumes it

Exit: 0 proven · 1 parked, red, unverifiable or abandoned · 2 usage
Config: ship.evidence.timeoutMin (default 30) bounds the wait on pending checks.`;

function usage(code: 0 | 2 = 2): never {
  printUsage(USAGE, code);
}

/** The host surface ship reads — a ReviewFacade slice, so tests drive
 *  it with a fake host. */
export type ShipHost = Pick<
  ReviewFacade,
  | 'resolveRepo'
  | 'parsePrRef'
  | 'prLink'
  | 'prMeta'
  | 'requiredStatusChecks'
  | 'requiredStatusCheckSpecs'
  | 'requiredCheckSnapshot'
  | 'commitChecks'
  | 'commitTree'
>;

export interface ShipDeps {
  dir: string;
  rev: ShipHost;
  /** the bro merge cycle — runMergeCycle in production */
  merge(argv: string[], observer: MergeObserver): Promise<void>;
  config: ShipConfig;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** gap between evidence reads */
  pollMs: number;
  /** stdout — the --json verdict line */
  out(line: string): void;
  /** chatter — stderr under --json */
  log(line: string): void;
}

/** Evidence re-read cadence while required checks are pending. */
export const EVIDENCE_POLL_MS = 30_000;

interface PrArgs {
  target: string;
  dryRun: boolean;
  json: boolean;
}

function usageError(msg: string): CommandError {
  return new CommandError(`ship: ${msg}`, { kind: 'usage', code: EXIT.usage, usage: USAGE });
}

const failUsage = (msg: string): never => {
  throw usageError(msg);
};

/** The PR fast path's argv — the shared grammar, minus the flags only
 *  the intent path reads. */
function parseShipArgs(argv: string[]): PrArgs {
  const args = parseShipArgv(argv, failUsage);
  if (args.target === undefined) {
    throw usageError('a target is required — free text, a bead id, KEY-N, or a PR number or link');
  }
  const intentOnly = intentOnlyFlag(args);
  if (intentOnly !== undefined)
    throw usageError(`${intentOnly} applies to an intent target, not a PR`);
  return { target: args.target, dryRun: args.dryRun, json: args.json };
}

/** The PR target form → the fast path's entry (merge); free text, bead
 *  ids and KEY-N run the pipeline intent path (ship-intent.ts). */
function resolveTarget(rev: ShipHost, target: string): PrTarget {
  if (/^\d+$/.test(target)) {
    const pr = Number(target);
    if (Number.isSafeInteger(pr) && pr > 0) return { repo: rev.resolveRepo([]), pr };
  }
  const ref = rev.parsePrRef(target);
  if (ref === null) {
    throw usageError(`target ${JSON.stringify(target)} is not a PR number or link`);
  }
  const here = rev.resolveRepo([]);
  if (ref.repo.toLowerCase() !== here.toLowerCase()) {
    // the merge cycle lands in the cwd's repo — a foreign link would
    // gate one repo and merge another
    throw usageError(`PR link names ${ref.repo}, but this checkout is ${here}`);
  }
  return { repo: here, pr: ref.pr };
}

const ENTRY_STAGE: ShipStage = 'merge';

const notInRepo = (): CommandError =>
  new CommandError('ship: not inside a git repository', { kind: 'config', code: EXIT.error });

/** The stages a run walks from its entry — the stage table's tail. */
const planFrom = (entry: ShipStage): ShipStage[] => SHIP_STAGES.slice(SHIP_STAGES.indexOf(entry));

// ---------------------------------------------------------------- run

interface RunCtx {
  deps: ShipDeps;
  t: PrTarget;
  dir: string;
  record: ShipRun;
  gate: GateSnapshot | null;
  landed: boolean;
  /** --json: the verdict line on stdout, chatter on stderr */
  json: boolean;
  bundle?: EvidenceBundle;
}

const iso = (deps: ShipDeps): string => new Date(deps.now()).toISOString();

function persist(ctx: RunCtx): void {
  ctx.record.updatedAt = iso(ctx.deps);
  writeJsonAtomic(`${ctx.dir}/run.json`, ctx.record);
}

type StageEnd =
  { status: 'done' } | { status: 'parked' | 'final'; verdict: ShipVerdict; reasons: string[] };
type StageHandler = (ctx: RunCtx) => Promise<StageEnd>;

/** merge — the bro merge cycle, observed: the last green gate snapshot
 *  is quoted verbatim, the landed hook says whether it landed. */
async function mergeStage(ctx: RunCtx): Promise<StageEnd> {
  const observer: MergeObserver = {
    onGate: (snap: MergeGateSnapshot) => {
      ctx.gate = { lines: gateLines(snap.state, snap.gate), capturedAt: iso(ctx.deps) };
    },
    onLanded: () => {
      ctx.landed = true;
    },
  };
  const prev = process.exitCode;
  try {
    await ctx.deps.merge([String(ctx.t.pr)], observer);
  } finally {
    // the cycle's own exit code is merge's verdict, not ship's — ship
    // decides its exit from the run's verdict
    process.exitCode = prev;
  }
  if (ctx.landed) return { status: 'done' };
  return {
    status: 'parked',
    verdict: 'parked',
    reasons: ['merge did not land — see bro merge output'],
  };
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Poll until the evaluator settles or the wait budget is spent. */
async function waitForEvidence(
  ctx: RunCtx
): Promise<{ report: EvidenceReport; meta?: PrMeta; polls: number }> {
  const { deps } = ctx;
  const deadline = deps.now() + deps.config.evidence.timeoutMin * 60_000;
  return pollEvidence(ctx, deadline, 1);
}

async function pollEvidence(
  ctx: RunCtx,
  deadline: number,
  polls: number
): Promise<{ report: EvidenceReport; meta?: PrMeta; polls: number }> {
  const { deps } = ctx;
  const { obs, meta } = observeEvidence(deps.rev, ctx.t);
  const report = evaluateEvidence(obs, { final: deps.now() >= deadline });
  if (report.verdict !== 'pending') return { report, meta, polls };
  deps.log(`ship: evidence pending — ${report.reasons.join('; ')}`);
  await deps.sleep(Math.max(0, Math.min(deps.pollMs, deadline - deps.now())));
  return pollEvidence(ctx, deadline, polls + 1);
}

const ROW_VERDICT = new Map<string, EvidenceVerdict>([
  ['pass', 'proven'],
  ['fail', 'red'],
]);

function verifyProof(r: EvidenceReport['rows'][number], at: string): VerifyRow['proof'] {
  if (r.proof !== undefined) {
    return {
      kind: r.proof.kind,
      ref: `tree=${r.proof.treeSha} pr-head=${r.proof.prHeadSha} landed=${r.proof.landedSha} check=${r.name}`,
    };
  }
  return { kind: 'commit-check', ref: `${at}#${r.name}` };
}

function verifyRows(report: EvidenceReport, t: PrTarget): VerifyRow[] {
  const at = `${t.repo}@${report.sha ?? 'unknown'}`;
  return report.rows.map(r => ({
    ac: `required check ${r.name} green on ${report.branch ?? 'the landed branch'}`,
    verdict: ROW_VERDICT.get(r.status) ?? 'unverifiable',
    proof: verifyProof(r, at),
  }));
}

/** evidence — prove the landed commit, then write the proof bundle. */
async function evidenceStage(ctx: RunCtx): Promise<StageEnd> {
  const { report, meta, polls } = await waitForEvidence(ctx);
  const verdict = report.verdict === 'pending' ? 'unverifiable' : report.verdict;
  const slice: SliceEvidence = {
    pr: ctx.record.target.link,
    repo: ctx.t.repo,
    number: ctx.t.pr,
    gate: ctx.gate,
    checks: {
      rows: report.rows,
      reasons: report.reasons,
      checkedAt: iso(ctx.deps),
      timeoutMin: ctx.deps.config.evidence.timeoutMin,
      polls,
    },
    verify: verifyRows(report, ctx.t),
  };
  if (meta?.mergeSha !== undefined) slice.mergedSha = meta.mergeSha;
  if (report.branch !== undefined) slice.branch = report.branch;
  if (report.sha !== undefined) slice.checks.sha = report.sha;
  const bundle: EvidenceBundle = {
    schema: SHIP_SCHEMA,
    run: ctx.record.run,
    verdict,
    generatedAt: iso(ctx.deps),
    slices: [slice],
  };
  const path = `${ctx.dir}/evidence.json`;
  writeJsonAtomic(path, bundle);
  ctx.record.bundle = path;
  ctx.bundle = bundle;
  return { status: 'final', verdict, reasons: report.reasons };
}

const STAGE_HANDLERS = new Map<ShipStage, StageHandler>([
  ['merge', mergeStage],
  ['evidence', evidenceStage],
]);

function stageHandler(stage: ShipStage): StageHandler {
  const h = STAGE_HANDLERS.get(stage);
  if (h === undefined) throw new Error(`ship: no handler for stage ${stage}`);
  return h;
}

/** Close the run on a non-`done` stage end. */
function settleRun(
  ctx: RunCtx,
  stage: ShipStage,
  end: Exclude<StageEnd, { status: 'done' }>
): void {
  ctx.record.stages.push({
    stage,
    status: end.status === 'final' ? 'done' : 'parked',
    verdict: end.verdict,
    reasons: end.reasons,
    at: iso(ctx.deps),
  });
  ctx.record.verdict = end.verdict;
  persist(ctx);
}

/** One stage — a throw parks the run on record before it propagates,
 *  so `ship status` never shows a dead run as running. */
async function runStage(ctx: RunCtx, stage: ShipStage): Promise<StageEnd> {
  try {
    return await stageHandler(stage)(ctx);
  } catch (err) {
    settleRun(ctx, stage, { status: 'parked', verdict: 'parked', reasons: [errText(err)] });
    throw err;
  }
}

/** Walk the plan; the first non-`done` stage decides the run. */
async function walk(ctx: RunCtx, plan: ShipStage[]): Promise<void> {
  for (const stage of plan) {
    ctx.record.stage = stage;
    persist(ctx);
    const end = await runStage(ctx, stage);
    if (end.status !== 'done') {
      settleRun(ctx, stage, end);
      return;
    }
    ctx.record.stages.push({ stage, status: 'done', at: iso(ctx.deps) });
  }
}

function report(ctx: RunCtx): void {
  const { record, deps } = ctx;
  const reasons = record.stages.at(-1)?.reasons ?? [];
  if (ctx.json) {
    deps.out(
      JSON.stringify({
        run: record.run,
        pr: record.target.link,
        verdict: record.verdict,
        stage: record.stage,
        bundle: record.bundle ?? null,
        reasons,
      })
    );
    return;
  }
  deps.log(
    `ship: run=${record.run} pr=${record.target.link} stage=${record.stage} verdict=${record.verdict}`
  );
  for (const r of reasons) deps.log(`ship:   ${r}`);
  if (record.bundle !== undefined) deps.log(`ship: proof bundle ${record.bundle}`);
}

function dryRun(deps: ShipDeps, t: PrTarget, args: PrArgs): void {
  const plan = planFrom(ENTRY_STAGE);
  const link = deps.rev.prLink(t.repo, t.pr);
  if (args.json) {
    deps.out(
      JSON.stringify({ dryRun: true, pr: link, entry: ENTRY_STAGE, stages: plan, questions: [] })
    );
    return;
  }
  deps.log(`ship: dry-run pr=${link} entry=${ENTRY_STAGE} stages=${plan.join('→')}`);
  deps.log('ship: no questions — the PR fast path asks nothing; nothing written');
}

/** `bro ship <PR>` with injected deps — the testable core. */
export async function runShip(argv: string[], deps: ShipDeps): Promise<ShipVerdict | 'dry-run'> {
  const args = parseShipArgs(argv);
  const t = resolveTarget(deps.rev, args.target);
  if (args.dryRun) {
    dryRun(deps, t, args);
    return 'dry-run';
  }
  const root = shipRoot(deps.dir);
  if (root === null) throw notInRepo();
  const startedAt = iso(deps);
  const run = mintShipRunId({ ...t, startedAt });
  const record: ShipRun = {
    schema: SHIP_SCHEMA,
    run,
    target: { repo: t.repo, pr: t.pr, link: deps.rev.prLink(t.repo, t.pr) },
    entry: ENTRY_STAGE,
    startedAt,
    updatedAt: startedAt,
    stage: ENTRY_STAGE,
    verdict: 'running',
    stages: [],
  };
  const ctx: RunCtx = {
    deps,
    t,
    dir: claimRunDir({ root, run }),
    record,
    gate: null,
    landed: false,
    json: args.json,
  };
  await walk(ctx, planFrom(ENTRY_STAGE));
  report(ctx);
  return record.verdict === 'running' ? 'unverifiable' : record.verdict;
}

// ------------------------------------------------------------- status

function statusLine(r: ShipRun): string {
  return `${r.run} verdict=${r.verdict} stage=${r.stage} pr=${r.target.link} started=${r.startedAt}`;
}

type StatusDeps = Pick<ShipDeps, 'dir' | 'out' | 'log'>;

/** A pipeline-formula ship run (the non-PR/intent path), projected for
 *  status. It is deliberately journal-shaped rather than pretending to be
 *  the PR fast path's proof-bundle record. */
interface PipelineShipStatus {
  source: 'pipeline';
  run: string;
  item: string;
  stage: string;
  verdict: string;
  startedAt: string;
  updatedAt: string;
  alert?: string;
  detail?: string;
}

const PIPELINE_JOURNAL_SUFFIX = '.journal.jsonl';
const SHIP_ONLY_STAGES = new Set(['interview', 'spec', 'incept', 'triage', 'develop']);
const CLOSED_VERDICTS = new Set(['declined', 'superseded', 'fix-forward', 'revert']);
const PARKED_VERDICTS = new Set([
  'questions',
  'duplicate',
  'conflict',
  'partial',
  'red',
  'unverifiable',
]);

function isShipFormulaFile(dir: string, run: string): boolean {
  try {
    const bytes = readPrivateFileSync({ path: join(dir, `${run}.formula.toml`) });
    return bytes.includes('engine = "spec-author"') && bytes.includes('engine = "fanout"');
  } catch {
    return false;
  }
}

function isShipJournal(dir: string, run: string, rows: { stage: string }[]): boolean {
  return isShipFormulaFile(dir, run) || rows.some(row => SHIP_ONLY_STAGES.has(row.stage));
}

function pipelineVerdict(last: { stage: string; verdict?: string; alert?: string }): string {
  if (last.alert !== undefined) return 'parked';
  if (last.verdict === undefined) return 'running';
  if (last.stage === 'capture' && last.verdict === 'captured') return 'proven';
  if (last.verdict === 'abandon') return 'abandoned';
  if (CLOSED_VERDICTS.has(last.verdict)) return 'closed';
  if (PARKED_VERDICTS.has(last.verdict)) return 'parked';
  return 'running';
}

function pipelineShipStatus(dir: string, run: string): PipelineShipStatus | undefined {
  const rows = readJournalFile(join(dir, `${run}${PIPELINE_JOURNAL_SUFFIX}`));
  const records = journalRecords(rows);
  if (records.length === 0 || !isShipJournal(dir, run, records)) return undefined;
  const first = records[0] as (typeof records)[number];
  const last = records.at(-1) as (typeof records)[number];
  const out: PipelineShipStatus = {
    source: 'pipeline',
    run,
    item: first.item,
    stage: last.stage,
    verdict: pipelineVerdict(last),
    startedAt: first.ts,
    updatedAt: last.ts,
  };
  if (last.alert !== undefined) out.alert = last.alert;
  if (last.detail !== undefined) out.detail = last.detail;
  return out;
}

function pipelineShipRuns(dir: string | null): PipelineShipStatus[] {
  if (dir === null) return [];
  let files: string[];
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- pipelineDir is the git-common-owned bro/pipeline root, never raw user input
    files = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return files
    .filter(file => file.endsWith(PIPELINE_JOURNAL_SUFFIX))
    .map(file => file.slice(0, -PIPELINE_JOURNAL_SUFFIX.length))
    .filter(run => RUN_ID_RE.test(run))
    .map(run => pipelineShipStatus(dir, run))
    .filter((run): run is PipelineShipStatus => run !== undefined)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

/** One status invocation: where runs live, where lines go, which form. */
interface StatusCtx {
  root: string;
  pipelineRoot: string | null;
  deps: StatusDeps;
  json: boolean;
}

function unreadableText(read: RunRead | undefined, run: string): string {
  if (read === undefined) return `no run ${run}`;
  if (read.ok) return `run ${run} unreadable: `;
  return `run ${run} unreadable: ${read.error}`;
}

function printSlice(log: (line: string) => void, slice: SliceEvidence): void {
  log(`  ${slice.pr} merged=${slice.mergedSha ?? 'unknown'} branch=${slice.branch ?? 'unknown'}`);
  for (const line of slice.gate?.lines ?? []) log(`    ${line}`);
  for (const row of slice.verify) {
    const proof =
      row.proof.kind === 'commit-check' ? '' : ` proof=${row.proof.kind} ${row.proof.ref}`;
    log(`    ${row.verdict} ${row.ac}${proof}`);
  }
  for (const reason of slice.checks.reasons) log(`    ! ${reason}`);
}

function pipelineStatusLine(run: PipelineShipStatus): string {
  return `${run.run} verdict=${run.verdict} stage=${run.stage} item=${run.item} started=${run.startedAt}`;
}

function showPipelineRun(ctx: StatusCtx, run: string): boolean {
  if (ctx.pipelineRoot === null) return false;
  const status = pipelineShipStatus(ctx.pipelineRoot, run);
  if (status === undefined) return false;
  if (ctx.json) ctx.deps.out(JSON.stringify({ run: status, evidence: null }));
  else ctx.deps.log(pipelineStatusLine(status));
  return true;
}

/** The fallback path when the PR-fast-path run record is absent or broken:
 *  a pipeline-formula run may still own the id. */
function showMissingShipRun(ctx: StatusCtx, run: string, read: RunRead | undefined): boolean {
  if (showPipelineRun(ctx, run)) return true;
  ctx.deps.log(`ship status: ${unreadableText(read, run)}`);
  return false;
}

/** Presentation is deliberately separate from lookup: JSON is one machine
 *  document, human output is the run line followed by slice proof detail. */
function printShipRun(ctx: StatusCtx, run: ShipRun, bundle: EvidenceBundle | null): void {
  if (ctx.json) {
    ctx.deps.out(JSON.stringify({ run, evidence: bundle }));
    return;
  }
  ctx.deps.log(statusLine(run));
  for (const slice of bundle?.slices ?? []) printSlice(ctx.deps.log, slice);
}

function showRun(ctx: StatusCtx, run: string): boolean {
  if (!isShipRunId(run)) throw usageError(`invalid run id ${JSON.stringify(run)}`);
  const ref = { root: ctx.root, run };
  const read = readShipRun(ref);
  if (!read?.ok) return showMissingShipRun(ctx, run, read);
  printShipRun(ctx, read.run, readEvidenceBundle(ref));
  return true;
}

const listRow = (r: RunRead): ShipRun | { run: string; error: string } =>
  r.ok ? r.run : { run: r.run, error: r.error };

function listRuns(ctx: StatusCtx): void {
  const reads = listShipRuns(ctx.root);
  const pipelineRuns = pipelineShipRuns(ctx.pipelineRoot);
  if (ctx.json) {
    ctx.deps.out(JSON.stringify({ runs: [...reads.map(listRow), ...pipelineRuns] }));
    return;
  }
  if (reads.length === 0 && pipelineRuns.length === 0) ctx.deps.log('ship status: no runs');
  for (const r of reads) {
    ctx.deps.log(r.ok ? statusLine(r.run) : `${r.run} unreadable: ${r.error}`);
  }
  for (const run of pipelineRuns) ctx.deps.log(pipelineStatusLine(run));
}

/** `status [<run>] [--json]` — strict: an unknown flag or a second id
 *  is a usage error. */
function parseStatusArgs(argv: string[]): { run?: string; json: boolean } {
  const unknown = argv.filter(a => a.startsWith('-') && a !== '--json');
  if (unknown.length > 0) throw usageError(`unknown flag ${unknown[0]}`);
  const positional = argv.filter(a => !a.startsWith('-'));
  if (positional.length > 1) throw usageError('status takes at most one run id');
  return { run: positional[0], json: argv.includes('--json') };
}

/** `bro ship status [<run>] [--json]` — read-only. Exit 1 when the
 *  named run is absent or unreadable. */
export function runShipStatus(argv: string[], deps: StatusDeps): boolean {
  const args = parseStatusArgs(argv);
  const root = shipRoot(deps.dir);
  if (root === null) throw notInRepo();
  const ctx: StatusCtx = {
    root,
    pipelineRoot: pipelineDir({ dir: deps.dir }),
    deps,
    json: args.json,
  };
  if (args.run !== undefined) return showRun(ctx, args.run);
  listRuns(ctx);
  return true;
}

// ---------------------------------------------------------------- CLI

const stderr = (line: string): void => {
  process.stderr.write(`${line}\n`);
};
const stdout = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
const chatter = (json: boolean): ((line: string) => void) =>
  json
    ? stderr
    : line => {
        console.log(line);
      };

function productionDeps(json: boolean): ShipDeps {
  const dir = process.cwd();
  const cfg = loadBroConfig(dir);
  ensureAuth('reviews', { dir }, { prefer: cfg.connectors });
  const config =
    ((cfg as Record<string, unknown>).ship as ShipConfig | undefined) ?? shipSection(undefined);
  return {
    dir,
    rev: reviewHost(undefined, cfg.connectors),
    merge: runMergeCycle,
    config,
    now: () => Date.now(),
    sleep: ms =>
      new Promise(resolve => {
        setTimeout(resolve, ms);
      }),
    pollMs: EVIDENCE_POLL_MS,
    out: stdout,
    log: chatter(json),
  };
}

/** Production abandon wiring — the tasks facade and the review host;
 *  a PR closes without deleting its branch (`closePr` never passes
 *  --delete-branch). A host that cannot close PRs fails loud. */
function abandonDeps(log: (line: string) => void): AbandonCliDeps {
  const dir = process.cwd();
  const cfg = loadBroConfig(dir);
  ensureAuth('reviews', { dir }, { prefer: cfg.connectors });
  const rev = reviewHost(undefined, cfg.connectors);
  return {
    dir,
    tasks: facade('tasks', { dir }, { prefer: cfg.connectors }),
    prs: hostAbandonPrs(rev),
    now: () => Date.now(),
    out: stdout,
    log,
  };
}

export async function runShipCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) usage(0);
  const json = argv.includes('--json');
  // every status print (ship's and the composed merge cycle's) is
  // chatter — under --json only the verdict line belongs on stdout
  if (json) console.log = console.error;
  const sub = SHIP_SUBCOMMANDS.get(argv[0] ?? '');
  if (sub !== undefined) {
    await sub(argv.slice(1), json);
    return;
  }
  const verdict = await shipTarget(argv, json);
  process.exitCode = verdict === 'proven' || verdict === 'dry-run' ? EXIT.ok : EXIT.error;
}

/** `ship status` / `ship abandon` — data-driven, each sets its exit. */
const SHIP_SUBCOMMANDS = new Map<string, (rest: string[], json: boolean) => MaybePromise<void>>([
  [
    'status',
    (rest, json) => {
      const ok = runShipStatus(rest, { dir: process.cwd(), out: stdout, log: chatter(json) });
      if (!ok) process.exitCode = EXIT.error;
    },
  ],
  [
    'abandon',
    async (rest, json) => {
      await runShipAbandon(rest, abandonDeps(chatter(json)));
      process.exitCode = EXIT.error;
    },
  ],
]);

/** A PR target keeps the merge fast path; free text, a bead or KEY-N
 *  mint one ship pipeline run at its entry stage. */
async function shipTarget(argv: string[], json: boolean): Promise<string> {
  const args = parseShipArgv(argv, failUsage);
  const target = args.target === undefined ? undefined : classifyTarget(args.target, beadExists);
  if (target === undefined || target.kind === 'pr') return runShip(argv, productionDeps(json));
  return runShipIntent(args, target, intentDeps(args), failUsage);
}
