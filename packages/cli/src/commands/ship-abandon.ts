/**
 * `bro ship abandon <run> --reason <text>` (specs/BRO-21-ship.spec.md
 * §Failure and compensation, S7). Closes the run's open `ship:<run>`
 * beads and open PRs — never another session's work — keeps the
 * branches of unmerged PRs, leaves merged code and the spec as they
 * are, and reports it. R10: the abandon is journaled — a terminal
 * `ship-abandoned` alert on the run and every child run (so the drive
 * tick's wake pass never resumes it) plus `abandon.json` in the ship
 * store.
 */
import { CommandError, EXIT, type TaskStore } from '@broject/core';
import {
  type AbandonPrs,
  type AbandonReport,
  abandonShipRun,
  appendJournalRow,
  type JournalRow,
  journalRecords,
  type PrRef,
  pipelineDir,
  pipelineJournalPath,
  planeIO,
  provenChildRunId,
  readJournalFile,
  runPrRefs,
  SHIP_ABANDONED_ALERT,
} from '@broject/pipeline';
import { readShipRun, recordShipAbandon, SHIP_RUN_ID_RE, shipRoot } from './ship-store.ts';

export const ABANDON_USAGE = `Usage: bro ship abandon <run> --reason <text> [--json]

  Close the run's open ship:<run> beads and open PRs (branches kept),
  leave merged PRs and the spec draft as they are, and journal the run
  abandoned so no wake resumes it.

Exit: 1 abandoned · 2 usage`;

export interface AbandonCliDeps {
  dir: string;
  tasks: Pick<TaskStore, 'list' | 'close' | 'deps'>;
  prs: AbandonPrs;
  now(): number;
  out(line: string): void;
  log(line: string): void;
}

interface AbandonArgs {
  run: string;
  reason: string;
  json: boolean;
}

function usageError(msg: string): CommandError {
  return new CommandError(`ship abandon: ${msg}`, {
    kind: 'usage',
    code: EXIT.usage,
    usage: ABANDON_USAGE,
  });
}

/** `--reason <text>` or `--reason=<text>` — blank is no reason. The
 *  inline form is split first, so one `--reason` pair is taken and a
 *  second one is left in `rest` as an unknown flag (fails loud). */
function reasonOf(argv: readonly string[]): { reason: string; rest: string[] } {
  const rest = argv.flatMap(a =>
    a.startsWith('--reason=') ? ['--reason', a.slice('--reason='.length)] : [a]
  );
  const at = rest.indexOf('--reason');
  const [, reason = ''] = at < 0 ? [] : rest.splice(at, 2);
  if (reason.trim() === '') throw usageError('--reason <text> is required');
  return { reason: reason.trim(), rest };
}

/** The one positional run id, proven safe. */
function runOf(rest: readonly string[]): string {
  const positional = rest.filter(a => !a.startsWith('-'));
  if (positional.length !== 1) throw usageError('exactly one run id');
  const [run = ''] = positional;
  if (!SHIP_RUN_ID_RE.test(run)) throw usageError(`unsafe run id ${JSON.stringify(run)}`);
  return run;
}

function parseAbandonArgs(argv: readonly string[]): AbandonArgs {
  const { reason, rest } = reasonOf(argv);
  const unknown = rest.find(a => a.startsWith('-') && a !== '--json');
  if (unknown !== undefined) throw usageError(`unknown flag ${unknown}`);
  return { run: runOf(rest), reason, json: rest.includes('--json') };
}

// --- the run's footprint ----------------------------------------------------------

/** One abandon's scope — the repo, the ship store, the run and why. */
interface AbandonScope {
  dir: string;
  root: string;
  run: string;
  reason: string;
  ts: string;
}

/** One run in the abandon footprint — its journal (when one exists)
 *  and the PRs its own rows journaled. */
interface RunEntry {
  id: string;
  file?: string;
  prs: PrRef[];
}

/** The run's journal and its rows — a missing file reads as no rows
 *  (readJournalFile's ENOENT contract), so an absent run is undefined. */
function journalOf(
  scope: AbandonScope,
  runId: string
): { file: string; rows: JournalRow[] } | undefined {
  const file = pipelineJournalPath({ dir: scope.dir, runId });
  if (file === null) return undefined;
  const rows = readJournalFile(file);
  return rows.length > 0 ? { file, rows } : undefined;
}

const JOURNAL_SUFFIX = '.journal.jsonl';

/** Fanout child run ids are derived over the canonical (parent, slice
 *  key, generation) tuple — `provenChildRunId` re-verifies the hash, so
 *  an independent run that merely shares the parent's dot-prefix is
 *  NEVER swept into the footprint. The pending-fanout window journals
 *  no payload naming the children, so the terminal cascade cannot rely
 *  on payload discovery alone: scan the plane's namespace as the
 *  naming-contract fallback, then let payload discovery cover any
 *  future non-prefixed child scheme. */
function provenNamespaceChildren(scope: AbandonScope, runId: string): string[] {
  const dir = pipelineDir({ dir: scope.dir });
  if (dir === null) return [];
  try {
    return planeIO(dir)
      .readDir()
      .filter(name => name.endsWith(JOURNAL_SUFFIX))
      .map(name => name.slice(0, name.length - JOURNAL_SUFFIX.length))
      .filter(id => SHIP_RUN_ID_RE.test(id) && provenChildRunId(runId, id))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Walk the run and its fanout children breadth-first — every journal
 *  read once per pass (the seen set bounds a cyclic payload). Discovery
 *  order is parent-first, so the returned entries cascade parent-down. */
function collectEntries(scope: AbandonScope): RunEntry[] {
  const entries = new Map<string, RunEntry>();
  const queue = [scope.run];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (entries.has(id)) continue;
    const found = journalOf(scope, id);
    const refs = found === undefined ? { prs: [], children: [] } : runPrRefs(found.rows);
    const entry: RunEntry = { id, prs: refs.prs };
    if (found !== undefined) entry.file = found.file;
    entries.set(id, entry);
    queue.push(...refs.children.filter(c => SHIP_RUN_ID_RE.test(c)));
    queue.push(...provenNamespaceChildren(scope, id));
  }
  return [...entries.values()];
}

/** The fast-path store record's PR — an unreadable record fails loud. */
function storedTarget(scope: AbandonScope): PrRef[] | undefined {
  const read = readShipRun({ root: scope.root, run: scope.run });
  if (read === undefined) return undefined;
  if (!read.ok) throw new CommandError(`ship abandon: ${read.error}`);
  return [{ repo: read.run.target.repo, pr: read.run.target.pr }];
}

/** Existence gate — a run neither journaled nor stored is nobody's
 *  work, and abandoning it must fail loud rather than report an empty
 *  success. */
function checkExists(scope: AbandonScope, entries: RunEntry[]): boolean {
  const own = storedTarget(scope);
  const journaled = entries.some(e => e.file !== undefined);
  if (own === undefined && !journaled) {
    throw new CommandError(
      `ship abandon: no ship run ${scope.run} — nothing journaled, nothing stored`
    );
  }
  return own !== undefined;
}

// --- journaling (R10) -------------------------------------------------------------

/** The terminal alert row on an item's tail. */
function alertRow(tail: JournalRow, seq: number, scope: AbandonScope): JournalRow {
  const row: JournalRow = {
    run_id: tail.run_id,
    item: tail.item,
    seq,
    stage: tail.stage,
    intent: 'alert',
    attempt: tail.attempt,
    formula_sha: tail.formula_sha,
    ts: scope.ts,
    alert: SHIP_ABANDONED_ALERT,
    detail: scope.reason,
  };
  if (tail.customer !== undefined) row.customer = tail.customer;
  return row;
}

/** One terminal alert per (run,item) tail — a re-run finds the alert
 *  already on the tail and appends nothing. */
function stampJournal(file: string, scope: AbandonScope): void {
  const records = journalRecords(readJournalFile(file));
  const tails = new Map<string, JournalRow>();
  for (const r of records) tails.set(r.item, r);
  const nextSeq = records.reduce((m, r) => Math.max(m, r.seq), 0) + 1;
  [...tails.values()]
    .filter(t => t.alert !== SHIP_ABANDONED_ALERT)
    .forEach((t, i) => {
      appendJournalRow(file, alertRow(t, nextSeq + i, scope));
    });
}

function printReport(deps: AbandonCliDeps, report: AbandonReport, args: AbandonArgs): void {
  if (args.json) {
    deps.out(JSON.stringify({ verdict: 'abandoned', ...report }));
    return;
  }
  const closed = report.closed.length > 0 ? report.closed.join(', ') : 'none';
  const lines = [`ship abandon ${report.run}: ${report.reason}`, `  beads closed: ${closed}`];
  for (const p of report.prs) lines.push(`  PR ${JSON.stringify(p.ref)}: ${p.action}`);
  if (report.branches.length > 0) lines.push(`  branches kept: ${report.branches.join(', ')}`);
  lines.push('  spec: left draft');
  for (const line of lines) deps.log(line);
}

/** Merge one run's abandon report into the accumulator — beads and
 *  branches dedupe, PR actions concatenate in cascade order. */
function mergeReport(acc: AbandonReport, next: AbandonReport): AbandonReport {
  return {
    run: acc.run,
    reason: acc.reason,
    closed: [...new Set([...acc.closed, ...next.closed])],
    prs: [...acc.prs, ...next.prs],
    branches: [...new Set([...acc.branches, ...next.branches])],
    spec: 'draft',
  };
}

/** Re-scan passes before the cascade gives up — a concurrent fanout
 *  that keeps minting children faster than the cascade closes them is
 *  an operator-visible failure, never a silent partial abandon. */
const MAX_CASCADE_PASSES = 16;

const emptyReport = (scope: AbandonScope): AbandonReport => ({
  run: scope.run,
  reason: scope.reason,
  closed: [],
  prs: [],
  branches: [],
  spec: 'draft',
});

/** One footprint entry end-to-end: close its labelled work and PRs,
 *  then stamp its journal terminal. The parent's fast-path store PR
 *  rides only the parent's own abandon. */
async function abandonEntry(
  scope: AbandonScope,
  deps: AbandonCliDeps,
  entry: RunEntry,
  storedPrs: PrRef[]
): Promise<AbandonReport> {
  const prs = entry.id === scope.run ? [...storedPrs, ...entry.prs] : entry.prs;
  const one = await abandonShipRun({ run: entry.id, reason: scope.reason, prs }, deps);
  if (entry.file !== undefined) stampJournal(entry.file, scope);
  return one;
}

/** Abandon the run and every fanout child, cascading. Each run's own
 *  `ship:<run>`-labelled beads close with THAT run's id (child-labelled
 *  work is never left open), and each journal is stamped terminal. The
 *  namespace is re-scanned after every pass: a child the fanout
 *  journals mid-abandon is swept by a later pass, and the wake pass
 *  independently refuses children of terminal parents — the race
 *  closes from both sides. */
async function cascadeAbandon(
  scope: AbandonScope,
  deps: AbandonCliDeps,
  storedPrs: PrRef[]
): Promise<AbandonReport> {
  const processed = new Set<string>();
  let report = emptyReport(scope);
  let fresh = collectEntries(scope).filter(e => !processed.has(e.id));
  let passes = 0;
  while (fresh.length > 0 && passes < MAX_CASCADE_PASSES) {
    for (const entry of fresh) {
      report = mergeReport(report, await abandonEntry(scope, deps, entry, storedPrs));
      processed.add(entry.id);
    }
    passes += 1;
    fresh = collectEntries(scope).filter(e => !processed.has(e.id));
  }
  if (fresh.length > 0) {
    throw new CommandError(
      `ship abandon: children keep appearing after ${MAX_CASCADE_PASSES} passes — a live fanout is racing the abandon`
    );
  }
  return report;
}

/** `bro ship abandon` — returns the report; the caller exits 1. */
export async function runShipAbandon(
  argv: readonly string[],
  deps: AbandonCliDeps
): Promise<AbandonReport> {
  const args = parseAbandonArgs(argv);
  const root = shipRoot(deps.dir);
  if (root === null) throw new CommandError('ship abandon: not inside a git repository');
  const ts = new Date(deps.now()).toISOString();
  const scope: AbandonScope = { dir: deps.dir, root, run: args.run, reason: args.reason, ts };
  const stored = checkExists(scope, collectEntries(scope));
  const storedPrs = storedTarget(scope) ?? [];
  const report = await cascadeAbandon(scope, deps, storedPrs);
  recordShipAbandon({ root, run: report.run }, { ...report, at: ts }, stored);
  printReport(deps, report, args);
  return report;
}
