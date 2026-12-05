/**
 * Compensation (specs/BRO-21-ship.spec.md §Failure and compensation,
 * S7) — the pure cores behind `bro ship abandon` and the develop
 * stage's abandoned slice.
 *
 * - {@link abandonShipRun}: close the run's open `ship:<run>` beads and
 *   open PRs; a PR closes WITHOUT deleting its branch (unmerged work
 *   stays recoverable); merged PRs are reported, never reverted here —
 *   a revert is its own asked PR. The spec stays `draft`.
 * - {@link abandonSlice}: close the slice bead with the reason and keep
 *   one deferred bead for its requirements (spec-ahead needs an open
 *   bead) — the spec is not amended behind the customer's back.
 *
 * Both are idempotent: a crash before the journal row re-runs to the
 * same end state (R10 — every compensation is journaled, nothing drops
 * silently).
 */
import { createHash } from 'node:crypto';
import type { MaybePromise, TaskRow, TaskStore } from '@broject/core';
import { type JournalRow, journalRecords, RUN_ID_RE } from '../journal.ts';
import { blockedCloseOrder } from './close-order.ts';
import { shipRunLabel } from './incept.ts';

/** The journal alert a `bro ship abandon` stamps on the run — the waker
 *  treats it as terminal, never as a park to resume. */
export const SHIP_ABANDONED_ALERT = 'ship-abandoned';

export class CompensationError extends Error {
  constructor(message: string) {
    super(`compensation: ${message}`);
    this.name = 'CompensationError';
  }
}

/** A PR reference as stage payloads journal it — number, URL/`#N`
 *  string, or a `{repo, pr}` record. */
export type PrRef = number | string | Record<string, unknown>;

export type PrLifecycle = 'OPEN' | 'MERGED' | 'CLOSED';

/** The review host slice abandon needs — read a PR, close it. `close`
 *  must never delete the head branch. */
export interface AbandonPrs {
  state(ref: PrRef): MaybePromise<{ state: PrLifecycle; branch?: string } | undefined>;
  close(ref: PrRef): MaybePromise<void>;
}

export interface AbandonDeps {
  tasks: Pick<TaskStore, 'list' | 'close' | 'deps'>;
  prs: AbandonPrs;
}

export interface AbandonInput {
  run: string;
  reason: string;
  prs: readonly PrRef[];
}

export type AbandonPrAction = 'closed' | 'kept-merged' | 'already-closed' | 'unresolved';

export interface AbandonedPr {
  ref: PrRef;
  action: AbandonPrAction;
  branch?: string;
}

export interface AbandonReport {
  run: string;
  reason: string;
  /** beads closed — only ever `ship:<run>` labelled ones */
  closed: string[];
  prs: AbandonedPr[];
  /** head branches of the closed (unmerged) PRs — kept, not deleted */
  branches: string[];
  /** the spec is left as it was authored — never published */
  spec: 'draft';
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isPrRef = (v: unknown): v is PrRef =>
  (typeof v === 'number' && Number.isInteger(v) && v > 0) ||
  (typeof v === 'string' && v.trim() !== '') ||
  isRecord(v);

/** Canonical dedupe key for a PR ref — JSON, never a bare concat. */
const refKey = (ref: PrRef): string => JSON.stringify(ref);

function checked(input: AbandonInput): string {
  if (!RUN_ID_RE.test(input.run)) {
    throw new CompensationError(`run id ${JSON.stringify(input.run)} is not label-safe`);
  }
  if (input.reason.trim() === '') throw new CompensationError('abandon needs a --reason');
  return shipRunLabel(input.run);
}

/** The run's open beads — re-checked against the label, so a backend
 *  that ignores the filter still never closes foreign work. */
function ownOpen(tasks: Pick<TaskStore, 'list'>, label: string): TaskRow[] {
  return tasks
    .list({ labels: [label], all: true })
    .filter(r => r.status !== 'closed' && (r.labels ?? []).includes(label));
}

const PR_ACTIONS: ReadonlyMap<PrLifecycle, AbandonPrAction> = new Map([
  ['OPEN', 'closed'],
  ['MERGED', 'kept-merged'],
  ['CLOSED', 'already-closed'],
]);

async function abandonPr(prs: AbandonPrs, ref: PrRef): Promise<AbandonedPr> {
  const read = await prs.state(ref);
  if (read === undefined) return { ref, action: 'unresolved' };
  const action = PR_ACTIONS.get(read.state) ?? 'unresolved';
  if (action === 'closed') await prs.close(ref);
  return read.branch === undefined ? { ref, action } : { ref, action, branch: read.branch };
}

const uniqueRefs = (refs: readonly PrRef[]): PrRef[] => [
  ...new Map(refs.map(r => [refKey(r), r])).values(),
];

/** Abandon a ship run: beads first (local, cheap), then each PR one at a
 *  time — provider calls are sequential, never a fan-out. */
export async function abandonShipRun(
  input: AbandonInput,
  deps: AbandonDeps
): Promise<AbandonReport> {
  const label = checked(input);
  const reason = `ship abandon: ${input.reason.trim()}`;
  const rows = ownOpen(deps.tasks, label);
  const order = blockedCloseOrder(
    deps.tasks,
    rows.map(r => r.id)
  );
  for (const id of order) deps.tasks.close(id, reason);
  const prs = await uniqueRefs(input.prs).reduce<Promise<AbandonedPr[]>>(async (acc, ref) => {
    const done = await acc;
    return [...done, await abandonPr(deps.prs, ref)];
  }, Promise.resolve([]));
  const branches = prs
    .filter(p => p.action === 'closed' && p.branch !== undefined)
    .map(p => p.branch as string);
  return {
    run: input.run,
    reason: input.reason.trim(),
    closed: order,
    prs,
    branches,
    spec: 'draft',
  };
}

// --- journal scan -------------------------------------------------------------

export interface RunRefs {
  prs: PrRef[];
  /** child run ids the develop stage started — each scanned the same way */
  children: string[];
}

function childRuns(payload: Record<string, unknown>): string[] {
  const slices = Array.isArray(payload.slices) ? payload.slices : [];
  return slices
    .filter(isRecord)
    .map(s => s.run)
    .filter((r): r is string => typeof r === 'string' && r !== '');
}

/** Every PR a run's stages journaled (`pr` payload fields) and every
 *  fanout child run — admit refusals carry no stage output and are
 *  skipped. Order-preserving, deduped. */
export function runPrRefs(rows: readonly JournalRow[]): RunRefs {
  const payloads = journalRecords([...rows])
    .filter(r => r.admit !== true && isRecord(r.payload))
    .map(r => r.payload as Record<string, unknown>);
  const prs = payloads.map(p => p.pr).filter(isPrRef);
  const children = payloads.flatMap(childRuns);
  return { prs: uniqueRefs(prs), children: [...new Set(children)] };
}

// --- abandoned slice ------------------------------------------------------------

const hash12 = (parts: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);

/** The idempotence label of a slice's deferred bead — hashed over the
 *  canonical (run, key) tuple. Deliberately NOT `ship:<run>`: deferred
 *  work outlives the run, so a later `bro ship abandon` leaves it. */
export const deferredLabel = (run: string, key: string): string =>
  `ship-deferred:${hash12([run, key])}`;

export interface AbandonSliceInput {
  run: string;
  slice: { key: string; id: string; title: string; requirements: readonly string[] };
  reason: string;
}

export interface AbandonedSlice {
  key: string;
  /** the slice bead closed now — absent when it was already closed */
  closed?: string;
  /** the open bead that keeps the slice's requirements */
  deferred: string;
}

export type SliceTasks = Pick<TaskStore, 'get' | 'list' | 'create' | 'close'>;

function deferredBead(tasks: SliceTasks, input: AbandonSliceInput): string {
  const label = deferredLabel(input.run, input.slice.key);
  const prior = tasks
    .list({ labels: [label], all: true })
    .find(r => (r.labels ?? []).includes(label));
  if (prior !== undefined) return prior.id;
  const reqs = input.slice.requirements.join(', ');
  return tasks.create({
    title: `Deferred: ${input.slice.title}`,
    description: [
      `Slice ${input.slice.key} (${input.slice.id}) was abandoned in ship run ${input.run}: ${input.reason}.`,
      `Its requirements (${reqs || 'none listed'}) stay in the spec; this bead keeps them open until the spec drops them.`,
    ].join('\n\n'),
    type: 'task',
    priority: 3,
    labels: [label, 'deferred'],
  }).id;
}

/** Close an abandoned slice's bead and keep its requirements on a
 *  deferred bead. Idempotent over re-runs. */
export function abandonSlice(tasks: SliceTasks, input: AbandonSliceInput): AbandonedSlice {
  if (input.reason.trim() === '') throw new CompensationError('slice abandon needs a reason');
  const deferred = deferredBead(tasks, input);
  const bead = tasks.get(input.slice.id);
  if (bead === undefined || bead.status === 'closed') return { key: input.slice.key, deferred };
  tasks.close(bead.id, `slice abandoned: ${input.reason} (deferred: ${deferred})`);
  return { key: input.slice.key, closed: bead.id, deferred };
}
