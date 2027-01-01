/**
 * mirror-queue — BRO-72's pure per-item pending-work mechanics. The queue
 * coalesces observations by backend item id at the greatest arbitrary-precision
 * sequence, keeps selection sticky only after projection, and produces a
 * deterministic drain order without performing network I/O.
 */
import { evaluateMirrorSelection, type MirrorSelectionOptions } from './mirror-selection.ts';
import {
  isUnsignedDecimal,
  requireMirrorEventV1,
  type MirrorEventOp,
  type MirrorEventV1,
} from './mirror-event.ts';
import { comparePathBytes } from './tree-manifest.ts';

export const MIRROR_QUEUE_STATE_VERSION = 1;
export const MIRROR_RETRY_BASE_MS = 1_000;
export const MIRROR_RETRY_CAP_MS = 3_600_000;
export const MIRROR_MAX_CONSECUTIVE_FAILURES = 8;

export interface MirrorProjectKeyV1 {
  ownerType: 'org' | 'user';
  owner: string;
  number: number;
}

/** The durable-state identity fixed by BRO-72. Any target or project identity
 *  change is setup-time law and therefore selects a different state key. */
export interface MirrorStateKeyV1 {
  backend: string;
  backendInstance: string;
  apiUrl: string;
  repository: string;
  project: MirrorProjectKeyV1 | null;
}

export interface MirrorQueuedEventV1 {
  event: MirrorEventV1;
  consecutiveFailures: number;
  /** Epoch milliseconds before which this item must not be drained. */
  nextAttemptAt?: number;
  /** True when opt-in was removed before projection. The newest observation is
   *  retained dormant so an already-successful in-flight create can reactivate it
   *  under sticky tracking instead of losing the user's newer intent. */
  canceled?: boolean;
}

export interface MirrorDeadLetterV1 {
  backendId: string;
  operation: MirrorEventOp;
  sequence: string;
  sanitizedHttpStatus: number | null;
  code: string;
  remediation: string;
}

export interface MirrorQueueItemV1 {
  id: string;
  /** True only after a non-delete projection success and until delete success. */
  tracked: boolean;
  /** A projected item's backend-delete memory; reappearing ids are projection dead letters. */
  deleted: boolean;
  appliedSequence?: string;
  /** Greatest backend sequence observed for this item, including unselected
   *  observations; this is the per-item coalescing watermark. */
  observedSequence?: string;
  pending?: MirrorQueuedEventV1;
  deadLetters: MirrorDeadLetterV1[];
}

export interface MirrorQueueStateV1 {
  stateVersion: 1;
  key: MirrorStateKeyV1;
  cursor?: string;
  /** Kept in UTF-8 byte order by every transition. */
  items: MirrorQueueItemV1[];
}

export type MirrorEnqueueDisposition =
  | 'enqueued'
  | 'replaced'
  | 'coalesced-stale'
  | 'dropped-stale'
  | 'dropped-unselected'
  | 'dead-letter';

export interface MirrorEnqueueResult {
  state: MirrorQueueStateV1;
  disposition: MirrorEnqueueDisposition;
  selected: boolean;
  deadLetter?: MirrorDeadLetterV1;
}

export class MirrorQueueEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MirrorQueueEventError';
  }
}

export type MirrorApplyDisposition = 'applied' | 'superseded' | 'missing';

export interface MirrorApplyResult {
  state: MirrorQueueStateV1;
  disposition: MirrorApplyDisposition;
}

export type MirrorFailureClass =
  | 'network'
  | 'rate-limit'
  | 'server'
  | 'authentication'
  | 'invalid-configuration'
  | 'duplicate-marker'
  | 'missing-remote'
  | 'tombstone-reuse'
  | 'other';

export interface MirrorFailureInput {
  class: MirrorFailureClass;
  /** Numeric status only — never a response body, header map, token, or URL. */
  sanitizedHttpStatus?: number;
  /** Honor a parsed Retry-After exactly when the projection layer has one. */
  retryAfterMs?: number;
  remediation?: string;
}

export type MirrorFailureDisposition = 'pending' | 'dead-letter' | 'stale' | 'missing';

export interface MirrorFailureResult {
  state: MirrorQueueStateV1;
  disposition: MirrorFailureDisposition;
  deadLetter?: MirrorDeadLetterV1;
}

interface PendingRow {
  itemId: string;
  queued: MirrorQueuedEventV1;
}

const DEAD_FAILURE_CLASSES: ReadonlySet<MirrorFailureClass> = new Set([
  'authentication',
  'invalid-configuration',
  'duplicate-marker',
  'missing-remote',
  'tombstone-reuse',
]);

const FAILURE_REMEDIATION: ReadonlyMap<MirrorFailureClass, string> = new Map([
  ['authentication', 'refresh the configured token environment and run bro setup again'],
  ['invalid-configuration', 'correct the locked mirror configuration and run full reconciliation'],
  ['duplicate-marker', 'choose one canonical GitHub issue manually, then run full reconciliation'],
  [
    'missing-remote',
    'restore the missing remote issue or repair durable mirror state, then run full reconciliation',
  ],
  [
    'tombstone-reuse',
    'do not reopen a retained tombstone; run full reconciliation after repairing the backend identity',
  ],
  ['network', 'retry after connectivity returns'],
  ['rate-limit', 'retry after the tracker rate limit resets'],
  ['server', 'retry after the tracker service recovers'],
  ['other', 'inspect the mirror diagnostic and run bro mirror sync after repair'],
]);

function normalizeUnsignedDecimal(value: string): string {
  let firstSignificant = 0;
  while (firstSignificant < value.length && value.charAt(firstSignificant) === '0') {
    firstSignificant += 1;
  }
  return firstSignificant === value.length ? '0' : value.slice(firstSignificant);
}

/** Numeric ordering for arbitrary-precision unsigned decimal text. Digit
 *  ASCII ordering is byte ordering; magnitude is decided by significant-digit
 *  length before any digit comparison. */
export function compareUnsignedDecimal(left: string, right: string): number {
  if (!isUnsignedDecimal(left) || !isUnsignedDecimal(right)) {
    throw new RangeError('unsigned decimal ordering requires unsigned decimal integer strings');
  }
  const a = normalizeUnsignedDecimal(left);
  const b = normalizeUnsignedDecimal(right);
  if (a.length !== b.length) return a.length - b.length;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function maxUnsignedDecimal(left: string, right: string): string {
  return compareUnsignedDecimal(left, right) >= 0 ? left : right;
}

export function createMirrorQueueState(key: MirrorStateKeyV1): MirrorQueueStateV1 {
  return { stateVersion: 1, key, items: [] };
}

function cloneState(state: MirrorQueueStateV1): MirrorQueueStateV1 {
  return structuredClone(state);
}

function sortItems(state: MirrorQueueStateV1): void {
  state.items.sort((left, right) => comparePathBytes(left.id, right.id));
}

function itemIndex(state: MirrorQueueStateV1, id: string): number {
  return state.items.findIndex(item => item.id === id);
}

function itemAt(state: MirrorQueueStateV1, id: string): MirrorQueueItemV1 | undefined {
  const index = itemIndex(state, id);
  return index < 0 ? undefined : state.items.at(index);
}

function itemHasState(item: MirrorQueueItemV1): boolean {
  return (
    item.tracked ||
    item.deleted ||
    item.appliedSequence !== undefined ||
    item.observedSequence !== undefined ||
    item.pending !== undefined ||
    item.deadLetters.length > 0
  );
}

function upsertItem(state: MirrorQueueStateV1, id: string): MirrorQueueItemV1 {
  const existing = itemAt(state, id);
  if (existing !== undefined) return existing;
  const item: MirrorQueueItemV1 = { id, tracked: false, deleted: false, deadLetters: [] };
  state.items.push(item);
  return item;
}

function pruneEmptyItem(state: MirrorQueueStateV1, id: string): void {
  const index = itemIndex(state, id);
  const item = itemAt(state, id);
  if (item !== undefined && !itemHasState(item)) state.items.splice(index, 1);
}

function eventItemId(event: MirrorEventV1): string {
  return event.subject.id;
}

function effectiveSelected(
  event: MirrorEventV1,
  tracked: boolean,
  options: MirrorSelectionOptions
): boolean {
  if (event.op === 'delete' || !('ancestors' in event.subject)) return tracked;
  return evaluateMirrorSelection(event.subject, { ...options, tracked }).selected;
}

interface CursorAdvance {
  state: MirrorQueueStateV1;
  sequence: string;
}

function advanceCursor(advance: CursorAdvance): void {
  advance.state.cursor =
    advance.state.cursor === undefined
      ? advance.sequence
      : maxUnsignedDecimal(advance.state.cursor, advance.sequence);
}

function replacePending(
  item: MirrorQueueItemV1,
  event: MirrorEventV1,
  selected: boolean
): MirrorEnqueueDisposition {
  const previous = item.pending;
  item.pending = {
    event,
    consecutiveFailures: previous?.consecutiveFailures ?? 0,
    ...(previous?.nextAttemptAt === undefined ? {} : { nextAttemptAt: previous.nextAttemptAt }),
    ...(selected ? {} : { canceled: true }),
  };
  return selected ? 'replaced' : 'dropped-unselected';
}

function enqueueNewest(
  state: MirrorQueueStateV1,
  event: MirrorEventV1,
  selected: boolean
): MirrorEnqueueDisposition {
  const id = eventItemId(event);
  if (!selected) return 'dropped-unselected';
  upsertItem(state, id).pending = { event, consecutiveFailures: 0 };
  return 'enqueued';
}

type PendingMirrorQueueItemV1 = MirrorQueueItemV1 & { pending: MirrorQueuedEventV1 };

function hasPending(item: MirrorQueueItemV1 | undefined): item is PendingMirrorQueueItemV1 {
  return item?.pending !== undefined;
}

function enqueueWithPending(
  item: PendingMirrorQueueItemV1,
  event: MirrorEventV1,
  selected: boolean
): MirrorEnqueueDisposition {
  const comparison = compareUnsignedDecimal(event.sequence, item.pending.event.sequence);
  if (comparison <= 0) return 'coalesced-stale';
  return replacePending(item, event, selected);
}

interface EnqueueDispositionInput {
  state: MirrorQueueStateV1;
  event: MirrorEventV1;
  selected: boolean;
  existing: MirrorQueueItemV1 | undefined;
  staleApplied: boolean;
}

function enqueueDisposition(input: EnqueueDispositionInput): MirrorEnqueueDisposition {
  if (hasPending(input.existing)) {
    return enqueueWithPending(input.existing, input.event, input.selected);
  }
  if (input.staleApplied) return 'dropped-stale';
  return enqueueNewest(input.state, input.event, input.selected);
}

function requireEventForStateKey(state: MirrorQueueStateV1, event: MirrorEventV1): void {
  if (event.backend !== state.key.backend || event.backendInstance !== state.key.backendInstance) {
    throw new MirrorQueueEventError('mirror event backend identity does not match the queue key');
  }
}

function deletedReuseLetter(event: MirrorEventV1): MirrorDeadLetterV1 {
  return {
    backendId: eventItemId(event),
    operation: event.op,
    sequence: event.sequence,
    sanitizedHttpStatus: null,
    code: 'mirror.deleted_id_reuse',
    remediation:
      'do not reopen or reuse the GitHub tombstone; run full reconciliation and repair the backend identity conflict',
  };
}

function updateObservedSequence(item: MirrorQueueItemV1, sequence: string): void {
  item.observedSequence =
    item.observedSequence === undefined
      ? sequence
      : maxUnsignedDecimal(item.observedSequence, sequence);
}

function enqueueDeletedReuse(
  state: MirrorQueueStateV1,
  item: MirrorQueueItemV1,
  event: MirrorEventV1
): MirrorEnqueueResult {
  advanceCursor({ state, sequence: event.sequence });
  updateObservedSequence(item, event.sequence);
  const deadLetter = deletedReuseLetter(event);
  item.deadLetters.push(deadLetter);
  sortItems(state);
  return { state, disposition: 'dead-letter', selected: false, deadLetter };
}

function isStaleObservation(item: MirrorQueueItemV1 | undefined, event: MirrorEventV1): boolean {
  return (
    item?.observedSequence !== undefined &&
    compareUnsignedDecimal(event.sequence, item.observedSequence) <= 0
  );
}

function hasOnlyObservedMetadata(item: MirrorQueueItemV1): boolean {
  return [
    !item.tracked,
    !item.deleted,
    item.appliedSequence === undefined,
    item.pending === undefined,
    item.deadLetters.length === 0,
  ].every(Boolean);
}

/** A same-watermark snapshot may be re-evaluated when the item is only an
 *  omission watermark. Label law is setup-time configuration, and BRO-72
 *  requires full reconciliation after it changes; when no newer backend event
 *  exists, that reconciliation snapshot necessarily repeats the same sequence. */
function isReevaluableSnapshot(item: MirrorQueueItemV1 | undefined, event: MirrorEventV1): boolean {
  if (item?.observedSequence === undefined) return false;
  return [
    event.op === 'snapshot',
    compareUnsignedDecimal(event.sequence, item.observedSequence) === 0,
    hasOnlyObservedMetadata(item),
  ].every(Boolean);
}

function shouldSkipObserved(item: MirrorQueueItemV1 | undefined, event: MirrorEventV1): boolean {
  if (!isStaleObservation(item, event)) return false;
  return !isReevaluableSnapshot(item, event);
}

function isDeletedReuse(
  item: MirrorQueueItemV1 | undefined,
  event: MirrorEventV1
): item is MirrorQueueItemV1 {
  return event.op !== 'delete' && item?.deleted === true;
}

function isStaleApplied(item: MirrorQueueItemV1, event: MirrorEventV1): boolean {
  return (
    item.pending === undefined &&
    item.appliedSequence !== undefined &&
    compareUnsignedDecimal(event.sequence, item.appliedSequence) <= 0
  );
}

/** Durably represent one validated observation in pure state. The cursor moves
 *  with the same state transition as the per-item outcome, so an acknowledged
 *  event is always either pending work, already-covered stale work, or an
 *  intentionally unselected no-op. Removing an opt-in cancels unprojected
 *  pending work; it never untracks work whose projection already succeeded. */
export function enqueueMirrorEvent(
  input: MirrorQueueStateV1,
  eventValue: unknown,
  options: MirrorSelectionOptions = {}
): MirrorEnqueueResult {
  const event = requireMirrorEventV1(eventValue);
  const state = cloneState(input);
  requireEventForStateKey(state, event);
  const id = eventItemId(event);
  const prior = itemAt(state, id);
  if (shouldSkipObserved(prior, event)) {
    return {
      state,
      disposition: hasPending(prior) ? 'coalesced-stale' : 'dropped-stale',
      selected: false,
    };
  }
  if (isDeletedReuse(prior, event)) {
    return enqueueDeletedReuse(state, prior, event);
  }
  const item = upsertItem(state, id);
  updateObservedSequence(item, event.sequence);
  const selected = effectiveSelected(event, item.tracked, options);
  advanceCursor({ state, sequence: event.sequence });
  const disposition = enqueueDisposition({
    state,
    event,
    selected,
    existing: item,
    staleApplied: isStaleApplied(item, event),
  });
  pruneEmptyItem(state, id);
  sortItems(state);
  return { state, disposition, selected };
}

function updateAppliedSequence(item: MirrorQueueItemV1, sequence: string): void {
  item.appliedSequence =
    item.appliedSequence === undefined
      ? sequence
      : maxUnsignedDecimal(item.appliedSequence, sequence);
}

function applyTracking(item: MirrorQueueItemV1, event: MirrorEventV1): void {
  if (event.op === 'delete') {
    item.tracked = false;
    item.deleted = true;
    return;
  }
  if (!item.deleted) item.tracked = true;
}

function deadLetterPendingAfterDelete(item: MirrorQueueItemV1, event: MirrorEventV1): void {
  if (event.op !== 'delete') return;
  if (item.pending === undefined) return;
  if (item.pending.event.op === 'delete') return;
  item.deadLetters.push(deletedReuseLetter(item.pending.event));
  delete item.pending;
}

function reactivateCanceledPending(item: MirrorQueueItemV1, event: MirrorEventV1): void {
  if (event.op === 'delete' || item.pending?.canceled !== true) return;
  delete item.pending.canceled;
}

function resetRetryAfterSuccess(item: MirrorQueueItemV1, matching: boolean): void {
  if (matching || item.pending === undefined) return;
  item.pending.consecutiveFailures = 0;
  delete item.pending.nextAttemptAt;
}

function hasProjectionEvidence(item: MirrorQueueItemV1): boolean {
  return [
    item.tracked,
    item.deleted,
    item.appliedSequence !== undefined,
    item.pending !== undefined,
    item.deadLetters.length > 0,
  ].some(Boolean);
}

/** Record remote-object existence before all projection stages complete.
 *  This is sticky tracking evidence only: it does not apply the event, advance
 *  its applied sequence, or remove the pending row. Once an issue exists,
 *  later opt-out must not cancel the unfinished projection and strand its
 *  relationships/Project state. */
export function trackMirrorEventProjection(
  input: MirrorQueueStateV1,
  eventValue: unknown
): MirrorQueueStateV1 {
  const event = requireMirrorEventV1(eventValue);
  const state = cloneState(input);
  requireEventForStateKey(state, event);
  const item = itemAt(state, eventItemId(event));
  if (item === undefined) return state;
  if (event.op !== 'delete' && !item.deleted) item.tracked = true;
  if (event.op !== 'delete') delete item.pending?.canceled;
  sortItems(state);
  return state;
}

/** Record a successful projection of one drained event. Matching is by
 *  `eventId`, so a newer coalesced pending event is never removed by an older
 *  drain that raced it. Success is projection evidence even when opt-in
 *  cancellation retained its dormant pending row. A wholly unknown event is
 *  missing rather than phantom projection evidence; any newer pending row's
 *  consecutive-failure epoch resets without losing its newer payload. */
export function markMirrorEventApplied(
  input: MirrorQueueStateV1,
  eventValue: unknown
): MirrorApplyResult {
  const event = requireMirrorEventV1(eventValue);
  const state = cloneState(input);
  requireEventForStateKey(state, event);
  const id = eventItemId(event);
  const item = itemAt(state, id);
  if (item === undefined) return { state, disposition: 'missing' };
  if (!hasProjectionEvidence(item)) return { state, disposition: 'missing' };
  updateObservedSequence(item, event.sequence);
  advanceCursor({ state, sequence: event.sequence });
  const currentProjection =
    item.appliedSequence === undefined ||
    compareUnsignedDecimal(event.sequence, item.appliedSequence) >= 0;
  if (currentProjection) {
    updateAppliedSequence(item, event.sequence);
    applyTracking(item, event);
    deadLetterPendingAfterDelete(item, event);
    reactivateCanceledPending(item, event);
  }
  const matching = item.pending?.event.eventId === event.eventId;
  if (matching) delete item.pending;
  resetRetryAfterSuccess(item, matching === true);
  pruneEmptyItem(state, id);
  sortItems(state);
  return { state, disposition: matching ? 'applied' : 'superseded' };
}

function finiteNonNegative(value: number): boolean {
  return [Number.isFinite(value), value >= 0].every(Boolean);
}

function requireNonNegativeMs(value: number | undefined, name: string): void {
  if (value === undefined) return;
  if (finiteNonNegative(value)) return;
  throw new RangeError(`${name} must be a finite non-negative millisecond count`);
}

function httpStatus(value: number): boolean {
  return [Number.isInteger(value), value >= 100, value <= 599].every(Boolean);
}

function requireHttpStatus(value: number | undefined): void {
  if (value === undefined) return;
  if (httpStatus(value)) return;
  throw new RangeError('sanitizedHttpStatus must be an integer HTTP status in [100, 599]');
}

function retryDelayMs(failures: number, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  return Math.min(MIRROR_RETRY_BASE_MS * 2 ** (failures - 1), MIRROR_RETRY_CAP_MS);
}

function deadLetterFor(
  event: MirrorEventV1,
  input: MirrorFailureInput,
  failures: number
): MirrorDeadLetterV1 {
  const exhaustion = failures >= MIRROR_MAX_CONSECUTIVE_FAILURES;
  const code = exhaustion ? 'mirror.item_failures' : `mirror.${input.class}`;
  return {
    backendId: eventItemId(event),
    operation: event.op,
    sequence: event.sequence,
    sanitizedHttpStatus: input.sanitizedHttpStatus ?? null,
    code,
    remediation:
      input.remediation ??
      FAILURE_REMEDIATION.get(input.class) ??
      'run bro mirror sync after repair',
  };
}

/** Record one projection-attempt failure without dropping retryable work.
 *  Network, rate-limit, server, and ordinary failures stay pending with a
 *  durable backoff. Authentication, invalid configuration, duplicate markers,
 *  and the eighth consecutive failure become explicit dead letters. Failure
 *  state is item-level because BRO-72 coalesces operations by item id: when a
 *  superseded attempt reports late, the current pending payload inherits the
 *  backoff/dead-letter outcome rather than letting the older operation lose
 *  rate-limit evidence or rewrite newer snapshot state. */
export function recordMirrorEventFailure(
  input: MirrorQueueStateV1,
  eventValue: unknown,
  failure: MirrorFailureInput,
  nowMs: number
): MirrorFailureResult {
  requireNonNegativeMs(nowMs, 'nowMs');
  requireNonNegativeMs(failure.retryAfterMs, 'retryAfterMs');
  requireHttpStatus(failure.sanitizedHttpStatus);
  const event = requireMirrorEventV1(eventValue);
  const state = cloneState(input);
  requireEventForStateKey(state, event);
  const id = eventItemId(event);
  const item = itemAt(state, id);
  if (item?.pending === undefined) return { state, disposition: 'missing' };
  const pending = item.pending;
  const failures = pending.consecutiveFailures + 1;
  const dead =
    failures >= MIRROR_MAX_CONSECUTIVE_FAILURES || DEAD_FAILURE_CLASSES.has(failure.class);
  if (!dead) {
    pending.consecutiveFailures = failures;
    pending.nextAttemptAt = nowMs + retryDelayMs(failures, failure.retryAfterMs);
    return { state, disposition: 'pending' };
  }
  const letter = deadLetterFor(pending.event, failure, failures);
  item.deadLetters.push(letter);
  delete item.pending;
  sortItems(state);
  return { state, disposition: 'dead-letter', deadLetter: letter };
}

function basePendingOrder(left: PendingRow, right: PendingRow): number {
  const sequence = compareUnsignedDecimal(left.queued.event.sequence, right.queued.event.sequence);
  if (sequence !== 0) return sequence;
  const item = comparePathBytes(left.itemId, right.itemId);
  return item !== 0
    ? item
    : comparePathBytes(left.queued.event.eventId, right.queued.event.eventId);
}

function pendingRows(state: MirrorQueueStateV1): PendingRow[] {
  return state.items.flatMap(item =>
    item.pending === undefined || item.pending.canceled === true
      ? []
      : [{ itemId: item.id, queued: item.pending }]
  );
}

function ancestorIds(row: PendingRow): string[] {
  const subject = row.queued.event.subject;
  return 'ancestors' in subject ? subject.ancestors.map(ancestor => ancestor.id) : [];
}

function insertSorted(rows: PendingRow[], row: PendingRow): void {
  const at = rows.findIndex(existing => basePendingOrder(row, existing) < 0);
  if (at < 0) rows.push(row);
  else rows.splice(at, 0, row);
}

interface Topology {
  indegree: Map<string, number>;
  dependents: Map<string, PendingRow[]>;
  byId: Map<string, PendingRow>;
}

function buildTopology(rows: PendingRow[]): Topology {
  const byId = new Map(rows.map(row => [row.itemId, row]));
  const indegree = new Map(rows.map(row => [row.itemId, 0]));
  const dependents = new Map<string, PendingRow[]>(rows.map(row => [row.itemId, []]));
  for (const row of rows) {
    for (const ancestorId of ancestorIds(row)) {
      const ancestor = byId.get(ancestorId);
      if (ancestor === undefined || ancestorId === row.itemId) continue;
      indegree.set(row.itemId, (indegree.get(row.itemId) ?? 0) + 1);
      dependents.get(ancestorId)?.push(row);
    }
  }
  return { indegree, dependents, byId };
}

function initiallyReadyRows(topology: Topology): PendingRow[] {
  const ready: PendingRow[] = [];
  for (const row of topology.byId.values()) {
    if ((topology.indegree.get(row.itemId) ?? 0) === 0) insertSorted(ready, row);
  }
  return ready;
}

function releaseDependents(row: PendingRow, topology: Topology, ready: PendingRow[]): void {
  for (const dependent of topology.dependents.get(row.itemId) ?? []) {
    const degree = (topology.indegree.get(dependent.itemId) ?? 0) - 1;
    topology.indegree.set(dependent.itemId, degree);
    if (degree === 0) insertSorted(ready, dependent);
  }
}

function drainReadyRows(ready: PendingRow[], topology: Topology): PendingRow[] {
  const ordered: PendingRow[] = [];
  while (ready.length > 0) {
    const row = ready.shift();
    if (row === undefined) break;
    ordered.push(row);
    releaseDependents(row, topology, ready);
  }
  return ordered;
}

function drainAcyclicRows(topology: Topology): { ordered: PendingRow[]; cyclic: PendingRow[] } {
  const ordered = drainReadyRows(initiallyReadyRows(topology), topology);
  const orderedIds = new Set(ordered.map(row => row.itemId));
  const cyclic = [...topology.byId.values()]
    .filter(row => !orderedIds.has(row.itemId))
    .sort(basePendingOrder);
  return { ordered, cyclic };
}

/** Deterministic pending order: a pending ancestor precedes its pending
 *  descendant wherever both are present; otherwise backend sequence order is
 *  preserved, with UTF-8 byte-order item and event ids as total tie-breakers.
 *  Cyclic lineage is impossible for a healthy backend; corrupt cycles are
 *  still total and deterministic rather than wedging the drain. */
export function orderedMirrorPendingEvents(state: MirrorQueueStateV1): MirrorQueuedEventV1[] {
  const rows = pendingRows(state);
  const drained = drainAcyclicRows(buildTopology(rows));
  return [...drained.ordered, ...drained.cyclic].map(row => row.queued);
}

/** The currently drainable subset in the same deterministic order. Backoff is
 *  a per-item eligibility filter, never a reordering rule. */
export function dueMirrorPendingEvents(
  state: MirrorQueueStateV1,
  nowMs: number
): MirrorQueuedEventV1[] {
  requireNonNegativeMs(nowMs, 'nowMs');
  return orderedMirrorPendingEvents(state).filter(
    queued => queued.nextAttemptAt === undefined || queued.nextAttemptAt <= nowMs
  );
}
