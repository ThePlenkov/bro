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

interface Footprint {
  /** journal files of the run and every child run, in discovery order */
  journals: string[];
  prs: PrRef[];
  /** the fast-path ship-store record exists */
  stored: boolean;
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

/** Fanout child run ids are prefixed by their parent (`run.S1.hash`),
 *  recursively. The pending-fanout window journals no payload naming
 *  them, so the terminal cascade cannot rely on payload discovery alone:
 *  scan the plane's namespace as the authoritative naming-contract
 *  fallback, then let payload discovery cover any future non-prefixed
 *  child scheme. */
function prefixedChildRuns(scope: AbandonScope): string[] {
  const dir = pipelineDir({ dir: scope.dir });
  if (dir === null) return [];
  const prefix = `${scope.run}.`;
  try {
    return planeIO(dir)
      .readDir()
      .filter(name => name.startsWith(prefix) && name.endsWith(JOURNAL_SUFFIX))
      .map(name => name.slice(0, name.length - JOURNAL_SUFFIX.length))
      .filter(id => SHIP_RUN_ID_RE.test(id))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Walk the run and its fanout children breadth-first — every journal
 *  read once (the seen set bounds a cyclic payload). */
function journalFootprint(scope: AbandonScope): { journals: string[]; prs: PrRef[] } {
  const seen = new Set<string>();
  const journals: string[] = [];
  const prs: PrRef[] = [];
  const queue = [scope.run, ...prefixedChildRuns(scope)];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const found = seen.has(id) ? undefined : journalOf(scope, id);
    seen.add(id);
    if (found === undefined) continue;
    journals.push(found.file);
    const refs = runPrRefs(found.rows);
    prs.push(...refs.prs);
    queue.push(...refs.children.filter(c => SHIP_RUN_ID_RE.test(c)));
  }
  return { journals, prs };
}

/** The fast-path store record's PR — an unreadable record fails loud. */
function storedTarget(scope: AbandonScope): PrRef[] | undefined {
  const read = readShipRun({ root: scope.root, run: scope.run });
  if (read === undefined) return undefined;
  if (!read.ok) throw new CommandError(`ship abandon: ${read.error}`);
  return [{ repo: read.run.target.repo, pr: read.run.target.pr }];
}

function footprint(scope: AbandonScope): Footprint {
  const own = storedTarget(scope);
  const fromJournal = journalFootprint(scope);
  if (own === undefined && fromJournal.journals.length === 0) {
    throw new CommandError(
      `ship abandon: no ship run ${scope.run} — nothing journaled, nothing stored`
    );
  }
  return {
    journals: fromJournal.journals,
    prs: [...(own ?? []), ...fromJournal.prs],
    stored: own !== undefined,
  };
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
  const fp = footprint(scope);
  const report = await abandonShipRun({ run: args.run, reason: args.reason, prs: fp.prs }, deps);
  for (const file of fp.journals) stampJournal(file, scope);
  recordShipAbandon({ root, run: report.run }, { ...report, at: ts }, fp.stored);
  printReport(deps, report, args);
  return report;
}
