/**
 * hook-dispatch — BRO-67's sequential validate → transform → observe
 * pipeline over the total orders locked by setup. Runtime does no sorting,
 * no hint interpretation, and no alias expansion here: `bro.lock` is the
 * ordering law. Failure policy is phase-specific: validate and transform
 * fail closed, while observe fails open with provenance.
 *
 * Accepted emissions are appended to a causal FIFO while their parent runs
 * and are drained only after that parent's dispatch completes. Validate
 * cannot emit; depth-1 emission requests are rejected without creating
 * depth 2. Core catalog entries are law here: extension catalogs may add
 * non-core entries, but they cannot redefine a core event's payload contract
 * or attention class.
 */
import { randomUUID } from 'node:crypto';
import type { BroLock, LockedHookOrdering } from './bro-lock.ts';
import {
  createStaticPriorityProjection,
  parseStaticPriorityProjection,
  resolveStaticPriority,
  STATIC_PRIORITY_PROJECTION_KEY,
  type StaticPriorityRow,
} from './priority-table.ts';
import { wellFormedString } from './well-formed.ts';
import { CORE_HOOK_EVENT_CATALOG, CORE_HOOK_EVENT_CONTRACTS } from './hook-catalog.ts';
import {
  admitJsonPayload,
  canonicalPayloadHash,
  createHookContext,
  deepFreezeJson,
  HOOK_PAYLOAD_MAX_BYTES,
  isJsonValue,
  type AttentionCandidate,
  type HookContext,
  type HookDepth,
  type HookEmission,
  type HookHandler,
  type HookPhase,
  type JsonValue,
} from './hook-event.ts';
import type { DecisionShadowLog, DecisionShadowRecordInput } from './decision-shadow-log.ts';
import type { EventSlotContract } from './slot-contract.ts';
import { estimateTokens } from './tokens.ts';

export type AttentionClass = 'blocking' | 'advisory';

export interface ClassifiedAttentionCandidate extends AttentionCandidate {
  /** bootstrap-core attribution of the handler that emitted the candidate;
   *  plugins cannot self-declare this priority-table key. */
  pluginId: string;
  /** catalog law — never emitter-controlled severity. */
  classification: AttentionClass;
  blocking: boolean;
}

export interface HookCatalogEntry {
  /** Required per catalog event. Absent catalog entries are advisory
   *  extension signals, never blocking by plugin request. */
  attention: AttentionClass;
  /** Core-catalog payload contract. Empty issues mean valid. */
  validatePayload?: (payload: JsonValue) => string[];
}

export interface HookPluginHandlers {
  validate?: HookHandler<unknown>;
  transform?: HookHandler<unknown>;
  observe?: HookHandler<unknown>;
}

export type HookEventStatus = 'completed' | 'vetoed' | 'failed';

export type HookHandlerOutcome =
  'allowed' | 'vetoed' | 'unchanged' | 'transformed' | 'observed' | 'failed' | 'skipped';

export interface HookHandlerJournalEntry {
  eventId: string;
  slotId: string;
  phase: HookPhase;
  pluginId: string;
  depth: HookDepth;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  outcome: HookHandlerOutcome;
  code?: string;
  message?: string;
  timedOut?: boolean;
  inputPayloadHash?: string;
  outputPayloadHash?: string;
  triggeringEventId?: string;
  reason?: string;
}

export interface HookEmissionRejection {
  code:
    | 'hook.reentrancy_depth_exceeded'
    | 'hook.event_unknown_slot'
    | 'hook.event_depth_rejected'
    | 'hook.payload_too_large'
    | 'hook.payload_invalid';
  pluginId: string;
  parentEventId: string;
  targetSlotId: string;
  reason: string;
}

export interface QueuedHookEmission {
  slotId: string;
  payload: JsonValue;
  depth: 1;
  emittedBy: { pluginId: string; eventId: string };
}

export interface HookEventOccurrence {
  eventId: string;
  slotId: string;
  depth: HookDepth;
  /** causal audit provenance for a queued child occurrence. */
  emittedBy?: { pluginId: string; eventId: string };
  occurredAt: string;
  repoStateHash: string;
  originalPayloadHash: string;
  finalPayloadHash?: string;
  status: HookEventStatus;
  handlers: HookHandlerJournalEntry[];
  emissionRejections: HookEmissionRejection[];
}

export interface HookInfrastructureJournalEvent {
  event: 'shadowlog.rotated';
  hookEventId: string;
  slotId: string;
  ts: string;
  bytesBefore: number;
  bytesAfter: number;
  droppedRecords: number;
  maxBytes: number;
}

export interface HookInfrastructureFailure {
  event: 'shadowlog.rotated';
  hookEventId: string;
  slotId: string;
  ts: string;
  bytesBefore: number;
  bytesAfter: number;
  droppedRecords: number;
  maxBytes: number;
  message: string;
}

export interface HookEventJournal {
  recordEvent(event: HookEventOccurrence): void;
  /** Infrastructure announcements adjacent to hook occurrences. Optional
   *  only because existing embedders predate BRO-68; production journals
   *  implement it so rotation can never disappear silently. */
  recordInfrastructureEvent?(event: HookInfrastructureJournalEvent): void;
}

/** In-memory provenance sink for tests and embedders that wire persistence
 *  themselves. The shape is the contract of this slice; durable storage is a
 *  host integration concern. */
export class InMemoryHookJournal implements HookEventJournal {
  readonly events: HookEventOccurrence[] = [];
  readonly infrastructureEvents: HookInfrastructureJournalEvent[] = [];

  recordEvent(event: HookEventOccurrence): void {
    this.events.push(event);
  }

  recordInfrastructureEvent(event: HookInfrastructureJournalEvent): void {
    this.infrastructureEvents.push(event);
  }
}

export interface HookVeto {
  pluginId: string;
  code: string;
  message: string;
  details?: JsonValue;
}

export interface HookFailure {
  pluginId: string;
  code: 'hook.transform_error';
  message: string;
}

export interface HookChildDrainFailure {
  slotId: string;
  emittedBy?: { pluginId: string; eventId: string };
  message: string;
}

export interface HookDispatchResult {
  eventId: string;
  slotId: string;
  status: HookEventStatus;
  depth: HookDepth;
  /** Final transformed payload when status is completed. */
  payload?: JsonValue;
  originalPayloadHash: string;
  finalPayloadHash?: string;
  veto?: HookVeto;
  failure?: HookFailure;
  /** candidates in emission order — decision inputs, not the final agent view. */
  attention: ClassifiedAttentionCandidate[];
  /** BRO-68's final static-table view: blocking first, then surviving advisory rows. */
  shown: ClassifiedAttentionCandidate[];
  /** advisory overflow suppressed by the locked static table. */
  suppressed: ClassifiedAttentionCandidate[];
  emitted: QueuedHookEmission[];
  /** Independent depth-1 occurrence results drained after this event. They
   *  are exposed so their attention and outcomes remain consumable; they
   *  never mutate this parent result. */
  children?: HookDispatchResult[];
  /** Infrastructure failures while draining independent children. They are
   *  carried outside the journal because journal persistence itself may be
   *  the failed component; they never change this parent outcome. */
  childFailures?: HookChildDrainFailure[];
  /** Contained infrastructure announcement failures. Rotation must not fail
   *  a completed hook, but the failure remains loud in the returned result. */
  infrastructureFailures?: HookInfrastructureFailure[];
  emissionRejections: HookEmissionRejection[];
  journal: HookEventOccurrence;
}

export class HookDispatchError extends Error {
  readonly code:
    | 'hook.event_unknown_slot'
    | 'hook.event_depth_rejected'
    | 'hook.payload_too_large'
    | 'hook.payload_invalid';

  constructor(code: HookDispatchError['code'], message: string) {
    super(message);
    this.name = 'HookDispatchError';
    this.code = code;
  }
}

export interface HookDispatchRequest {
  slotId: string;
  payload: unknown;
  depth?: HookDepth;
  emittedBy?: { pluginId: string; eventId: string };
}

export interface HookDispatcherOptions {
  lock: BroLock;
  /** Extension event contracts. Core catalog contracts are built in and
   *  cannot be redefined by this map. */
  contracts?: ReadonlyMap<string, EventSlotContract>;
  handlers: ReadonlyMap<string, HookPluginHandlers>;
  catalog?: ReadonlyMap<string, HookCatalogEntry>;
  repoStateHash: string | (() => string);
  journal?: HookEventJournal;
  /** BRO-68's mandatory attention-evidence sink. Production hosts wire the
   *  repository-local file sink; memory sinks exist for tests/embedders, never
   *  as a production opt-out. */
  shadowLog: DecisionShadowLog;
  now?: () => number;
  /** test/clock seam — production uses randomUUID; callers never supply ids. */
  newEventId?: () => string;
}

interface DispatchState {
  options: HookDispatcherOptions;
  contract: EventSlotContract;
  catalog?: HookCatalogEntry;
  ordering: LockedHookOrdering;
  eventId: string;
  slotId: string;
  depth: HookDepth;
  emittedBy?: { pluginId: string; eventId: string };
  occurredAt: string;
  repoStateHash: string;
  originalPayloadHash: string;
  payload: JsonValue;
  attentionClass: AttentionClass;
  attention: ClassifiedAttentionCandidate[];
  rows: HookHandlerJournalEntry[];
  emitted: QueuedHookEmission[];
  emissionRejections: HookEmissionRejection[];
}

interface Invocation {
  result: unknown;
  failed: boolean;
  message?: string;
  timedOut?: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

interface Terminal {
  status: 'vetoed' | 'failed';
  pluginId: string;
  code: string;
  message: string;
  details?: JsonValue;
}

const EMPTY_ORDERING: LockedHookOrdering = {
  validate: [],
  transform: [],
  observe: [],
};
const ATTENTION_SEVERITIES = new Set(['info', 'warn', 'urgent']);
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function recordValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function lockedOrdering(lock: BroLock, slotId: string): LockedHookOrdering {
  return recordValue(lock.hooks, slotId) ?? EMPTY_ORDERING;
}

function contractFor(
  options: HookDispatcherOptions,
  slotId: string
): EventSlotContract | undefined {
  return CORE_HOOK_EVENT_CONTRACTS.get(slotId) ?? options.contracts?.get(slotId);
}

function catalogFor(options: HookDispatcherOptions, slotId: string): HookCatalogEntry | undefined {
  return CORE_HOOK_EVENT_CATALOG.get(slotId) ?? options.catalog?.get(slotId);
}

function handlerFor(
  handlers: ReadonlyMap<string, HookPluginHandlers>,
  pluginId: string,
  phase: HookPhase
): HookHandler<unknown> | undefined {
  const registration = handlers.get(pluginId);
  if (registration === undefined) return undefined;
  if (phase === 'validate') return registration.validate;
  if (phase === 'transform') return registration.transform;
  return registration.observe;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function invokeWithTimeout(
  handler: HookHandler<unknown>,
  context: HookContext,
  timeoutMs: number
): Promise<{ ok: true; result: unknown } | { ok: false; message: string; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`hook handler timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  const invocation = Promise.resolve().then(() => handler(context));
  void invocation.catch(() => undefined);
  try {
    const result = await Promise.race([invocation, timeout]);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, message: errorText(err), timedOut };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every(key => allowedKeys.has(key));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && wellFormedString(value);
}

function attentionSeverity(value: unknown): boolean {
  return typeof value === 'string' && ATTENTION_SEVERITIES.has(value);
}

function attentionText(value: unknown): boolean {
  return typeof value === 'string';
}

function attentionSize(row: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(row), 'utf8') <= HOOK_PAYLOAD_MAX_BYTES;
}

const ATTENTION_FIELD_RULES: readonly ((row: Record<string, unknown>) => boolean)[] = [
  row => nonEmptyString(row.messageId),
  row => attentionSeverity(row.severity),
  row => attentionText(row.text),
  attentionSize,
];

function validAttentionCandidate(value: unknown): value is AttentionCandidate {
  if (!plainResultObject(value)) return false;
  if (!onlyKeys(value, ['messageId', 'severity', 'text'])) return false;
  return ATTENTION_FIELD_RULES.every(rule => rule(value));
}

function validAttentionList(value: unknown): value is AttentionCandidate[] {
  return value === undefined || (Array.isArray(value) && value.every(validAttentionCandidate));
}

function plainResultObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validVetoResult(row: Record<string, unknown>): boolean {
  if (!onlyKeys(row, ['decision', 'code', 'message', 'details'])) return false;
  if (typeof row.code !== 'string' || row.code === '') return false;
  if (typeof row.message !== 'string') return false;
  return row.details === undefined || isJsonValue(row.details);
}

function validAllowResult(row: Record<string, unknown>): boolean {
  return onlyKeys(row, ['decision', 'attention']) && validAttentionList(row.attention);
}

function validValidateResult(value: unknown): boolean {
  if (value === undefined) return true;
  if (!plainResultObject(value)) return false;
  if (value.decision === 'allow') return validAllowResult(value);
  if (value.decision === 'veto') return validVetoResult(value);
  return false;
}

function validTransformResult(value: unknown): boolean {
  if (value === undefined) return true;
  if (!plainResultObject(value)) return false;
  return (
    onlyKeys(value, ['payload', 'attention']) &&
    isJsonValue(value.payload) &&
    validAttentionList(value.attention)
  );
}

function validObserveResult(value: unknown): boolean {
  if (value === undefined) return true;
  if (!plainResultObject(value)) return false;
  return onlyKeys(value, ['attention']) && validAttentionList(value.attention);
}

function validResultForPhase(phase: HookPhase, value: unknown): boolean {
  if (phase === 'validate') return validValidateResult(value);
  if (phase === 'transform') return validTransformResult(value);
  return validObserveResult(value);
}

function copyAttentionCandidate(candidate: AttentionCandidate): AttentionCandidate {
  return {
    messageId: candidate.messageId,
    severity: candidate.severity,
    text: candidate.text,
  };
}

function optionalAttention(row: Record<string, unknown>): { attention?: AttentionCandidate[] } {
  if (row.attention === undefined) return {};
  const candidates = row.attention as AttentionCandidate[];
  return { attention: candidates.map(copyAttentionCandidate) };
}

function normalizeValidateResult(row: Record<string, unknown>): unknown {
  if (row.decision === 'veto') {
    return {
      decision: 'veto',
      code: row.code,
      message: row.message,
      ...(row.details === undefined ? {} : { details: row.details }),
    };
  }
  return { decision: 'allow', ...optionalAttention(row) };
}

function normalizeResultForPhase(phase: HookPhase, value: unknown): unknown {
  if (value === undefined) return undefined;
  const row = value as Record<string, unknown>;
  if (phase === 'validate') return normalizeValidateResult(row);
  if (phase === 'transform') return { payload: row.payload, ...optionalAttention(row) };
  return { ...optionalAttention(row) };
}

function inspectResultForPhase(
  phase: HookPhase,
  value: unknown
): { ok: true; result: unknown } | { ok: false } {
  if (!validResultForPhase(phase, value)) return { ok: false };
  return { ok: true, result: normalizeResultForPhase(phase, value) };
}

function resultAttention(result: unknown): AttentionCandidate[] {
  if (!plainResultObject(result)) return [];
  const attention = result.attention;
  return Array.isArray(attention) ? (attention as AttentionCandidate[]) : [];
}

export function classifyAttentionCandidate(
  attentionClass: AttentionClass,
  candidate: AttentionCandidate,
  pluginId: string
): ClassifiedAttentionCandidate {
  return Object.freeze({
    ...candidate,
    pluginId,
    classification: attentionClass,
    blocking: attentionClass === 'blocking',
  });
}

function collectAttention(state: DispatchState, result: unknown, pluginId: string): void {
  for (const candidate of resultAttention(result)) {
    state.attention.push(classifyAttentionCandidate(state.attentionClass, candidate, pluginId));
  }
}

function phaseContractIssues(catalog: HookCatalogEntry | undefined, payload: JsonValue): string[] {
  if (catalog?.validatePayload === undefined) return [];
  try {
    const issues = catalog.validatePayload(payload);
    if (!Array.isArray(issues)) return ['catalog validator returned a malformed issue list'];
    return issues.filter(issue => typeof issue === 'string');
  } catch (err) {
    return [`catalog validator failed: ${errorText(err)}`];
  }
}

function identityValue(
  payload: JsonValue,
  path: readonly string[]
): { present: boolean; json?: string } {
  if (path.length === 0) return { present: true, json: JSON.stringify(payload) };
  if (!plainResultObject(payload)) return { present: false };
  const [key, ...rest] = path;
  const descriptor = Object.getOwnPropertyDescriptor(payload, key);
  if (descriptor === undefined) return { present: false };
  return identityValue(descriptor.value as JsonValue, rest);
}

const IDENTITY_PATHS: readonly (readonly string[])[] = [
  ['session', 'id'],
  ['command', 'id'],
  ['gate', 'id'],
  ['sessionId'],
];

function identitiesPreserved(original: JsonValue, replacement: JsonValue): boolean {
  return IDENTITY_PATHS.every(path => {
    const before = identityValue(original, path);
    if (!before.present) return true;
    const after = identityValue(replacement, path);
    return after.present && after.json === before.json;
  });
}

function replacementIssue(state: DispatchState, replacement: unknown): string | null {
  if (!isJsonValue(replacement)) return 'replacement is outside the closed JSON-value algebra';
  const admitted = admitJsonPayload(replacement);
  if (!admitted.ok) return admitted.reason;
  const issues = phaseContractIssues(state.catalog, replacement);
  if (issues.length > 0) return issues[0] ?? 'replacement violates the catalog payload contract';
  if (!identitiesPreserved(state.payload, replacement)) {
    return 'replacement changes an immutable entity identity field';
  }
  return null;
}

interface EmissionRejectionDetail {
  targetSlotId: string;
  code: HookEmissionRejection['code'];
  reason: string;
}

function emissionRejection(
  state: DispatchState,
  emittedBy: { pluginId: string; eventId: string },
  rejection: EmissionRejectionDetail
): void {
  state.emissionRejections.push({
    code: rejection.code,
    pluginId: emittedBy.pluginId,
    parentEventId: emittedBy.eventId,
    targetSlotId: rejection.targetSlotId,
    reason: rejection.reason,
  });
}

function lockedSlotKnown(state: DispatchState, slotId: string): boolean {
  return recordValue(state.options.lock.hooks, slotId) !== undefined;
}

type EmissionPayloadAdmission = { ok: true; payload: JsonValue } | { ok: false };

interface EmissionPayloadRejection {
  code: HookEmissionRejection['code'];
  reason: string;
}

function rejectEmissionPayload(
  state: DispatchState,
  event: HookEmission,
  emittedBy: { pluginId: string; eventId: string },
  rejection: EmissionPayloadRejection
): { ok: false } {
  emissionRejection(state, emittedBy, { targetSlotId: event.slotId, ...rejection });
  return { ok: false };
}

function admitEmissionPayload(
  state: DispatchState,
  event: HookEmission,
  emittedBy: { pluginId: string; eventId: string }
): EmissionPayloadAdmission {
  const admitted = admitJsonPayload(event.payload);
  if (!admitted.ok) {
    return rejectEmissionPayload(state, event, emittedBy, {
      code: admitted.code,
      reason: admitted.reason,
    });
  }
  const catalog = catalogFor(state.options, event.slotId);
  const issues = phaseContractIssues(catalog, admitted.payload.value);
  if (issues.length === 0) return { ok: true, payload: admitted.payload.value };
  return rejectEmissionPayload(state, event, emittedBy, {
    code: 'hook.payload_invalid',
    reason: issues[0] ?? 'payload violates the catalog contract',
  });
}

function depthRejectionReason(contract: EventSlotContract | undefined): string {
  if (contract === undefined) return 'target slot has no event slot contract';
  return 'target slot admits only depth-0 events';
}

/** Structural emission admission. Draining the accepted FIFO is bro-snveh;
 *  rejection order here is already the spec order: unknown slot, depth, size,
 *  then core payload contract. */
function acceptEmission(
  state: DispatchState,
  event: HookEmission,
  emittedBy: { pluginId: string; eventId: string }
): void {
  if (!lockedSlotKnown(state, event.slotId)) {
    emissionRejection(state, emittedBy, {
      targetSlotId: event.slotId,
      code: 'hook.event_unknown_slot',
      reason: 'target slot is absent from the locked hook table',
    });
    return;
  }
  if (state.depth === 1) {
    emissionRejection(state, emittedBy, {
      targetSlotId: event.slotId,
      code: 'hook.reentrancy_depth_exceeded',
      reason: 'a depth-1 emission would create depth 2',
    });
    return;
  }
  const contract = contractFor(state.options, event.slotId);
  if (contract === undefined || contract.maxReentrancyDepth < 1) {
    emissionRejection(state, emittedBy, {
      targetSlotId: event.slotId,
      code: 'hook.event_depth_rejected',
      reason: depthRejectionReason(contract),
    });
    return;
  }
  const admission = admitEmissionPayload(state, event, emittedBy);
  if (admission.ok) {
    state.emitted.push(
      Object.freeze({
        slotId: event.slotId,
        payload: deepFreezeJson(admission.payload),
        depth: 1,
        emittedBy,
      })
    );
  }
}

function snapshotEmission(event: HookEmission): HookEmission {
  if (!plainResultObject(event)) throw new TypeError('hook emission must be an object');
  const slotId = event.slotId;
  if (typeof slotId !== 'string') throw new TypeError('hook emission slotId must be a string');
  return { slotId, payload: event.payload };
}

function contextFor(
  state: DispatchState,
  phase: HookPhase,
  pluginId: string,
  emissionOpen: () => boolean
): HookContext {
  return createHookContext({
    slotId: state.slotId,
    phase,
    depth: state.depth,
    emittedBy: state.emittedBy,
    occurredAt: state.occurredAt,
    eventId: state.eventId,
    repoStateHash: state.repoStateHash,
    payload: state.payload,
    pluginId,
    onEmit: (event, emittedBy) => {
      if (!emissionOpen()) throw new Error('hook emission capability is closed');
      acceptEmission(state, snapshotEmission(event), emittedBy);
    },
  });
}

interface InvocationTiming {
  startMs: number;
  startedAt: string;
  now: () => number;
}

interface InvocationOutcome {
  result: unknown;
  failed: boolean;
  message?: string;
  timedOut?: boolean;
}

function finishInvocation(timing: InvocationTiming, outcome: InvocationOutcome): Invocation {
  const finishedMs = timing.now();
  return {
    result: outcome.result,
    failed: outcome.failed,
    ...(outcome.message === undefined ? {} : { message: outcome.message }),
    ...(outcome.timedOut === undefined ? {} : { timedOut: outcome.timedOut }),
    startedAt: timing.startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - timing.startMs,
  };
}

type InvocationContextBuild = { ok: true; context: HookContext } | { ok: false; message: string };

function buildInvocationContext(
  state: DispatchState,
  phase: HookPhase,
  pluginId: string,
  emissionIsOpen: () => boolean
): InvocationContextBuild {
  try {
    return { ok: true, context: contextFor(state, phase, pluginId, emissionIsOpen) };
  } catch (err) {
    return {
      ok: false,
      message: `hook invocation context could not be constructed: ${errorText(err)}`,
    };
  }
}

async function invokePhase(
  state: DispatchState,
  phase: HookPhase,
  pluginId: string
): Promise<Invocation> {
  const now = state.options.now ?? Date.now;
  const startMs = now();
  const timing = { startMs, startedAt: new Date(startMs).toISOString(), now };
  const finish = (result: unknown, failed: boolean, message?: string, timedOut?: boolean) =>
    finishInvocation(timing, {
      result,
      failed,
      ...(message === undefined ? {} : { message }),
      ...(timedOut === undefined ? {} : { timedOut }),
    });
  const handler = handlerFor(state.options.handlers, pluginId, phase);
  if (handler === undefined) {
    return finish(undefined, true, 'locked handler has no registered implementation');
  }
  let emissionOpen = true;
  const built = buildInvocationContext(state, phase, pluginId, () => emissionOpen);
  if (!built.ok) return finish(undefined, true, built.message);
  const { context } = built;
  try {
    const invoked = await invokeWithTimeout(handler, context, state.contract.timeoutMs);
    if (!invoked.ok) return finish(undefined, true, invoked.message, invoked.timedOut);
    let inspected: ReturnType<typeof inspectResultForPhase>;
    try {
      inspected = inspectResultForPhase(phase, invoked.result);
    } catch (err) {
      return finish(
        undefined,
        true,
        `${phase} handler result could not be inspected: ${errorText(err)}`
      );
    }
    if (!inspected.ok)
      return finish(undefined, true, `${phase} handler returned a malformed result`);
    return finish(inspected.result, false);
  } finally {
    emissionOpen = false;
  }
}

function baseRow(
  state: DispatchState,
  phase: HookPhase,
  pluginId: string,
  invocation: Invocation
): HookHandlerJournalEntry {
  return {
    eventId: state.eventId,
    slotId: state.slotId,
    phase,
    pluginId,
    depth: state.depth,
    startedAt: invocation.startedAt,
    finishedAt: invocation.finishedAt,
    durationMs: invocation.durationMs,
    outcome: 'failed',
    ...(invocation.message === undefined ? {} : { message: invocation.message }),
    ...(invocation.timedOut === undefined ? {} : { timedOut: invocation.timedOut }),
  };
}

function skippedRow(
  state: DispatchState,
  phase: HookPhase,
  pluginId: string,
  reason: string
): HookHandlerJournalEntry {
  return {
    eventId: state.eventId,
    slotId: state.slotId,
    phase,
    pluginId,
    depth: state.depth,
    outcome: 'skipped',
    triggeringEventId: state.eventId,
    reason,
  };
}

function appendSkipped(
  state: DispatchState,
  phase: HookPhase,
  pluginIds: readonly string[],
  reason: string
): void {
  state.rows.push(...pluginIds.map(pluginId => skippedRow(state, phase, pluginId, reason)));
}

function appendSkippedAfterValidate(state: DispatchState, index: number, reason: string): void {
  appendSkipped(state, 'validate', state.ordering.validate.slice(index + 1), reason);
  appendSkipped(state, 'transform', state.ordering.transform, reason);
  appendSkipped(state, 'observe', state.ordering.observe, reason);
}

function appendSkippedAfterTransform(state: DispatchState, index: number, reason: string): void {
  appendSkipped(state, 'transform', state.ordering.transform.slice(index + 1), reason);
  appendSkipped(state, 'observe', state.ordering.observe, reason);
}

function validateTerminal(result: unknown, pluginId: string): Terminal | null {
  if (!plainResultObject(result) || result.decision !== 'veto') return null;
  return {
    status: 'vetoed',
    pluginId,
    code: String(result.code),
    message: String(result.message),
    ...(result.details === undefined ? {} : { details: result.details as JsonValue }),
  };
}

async function runValidatePhase(state: DispatchState): Promise<Terminal | null> {
  for (const [index, pluginId] of state.ordering.validate.entries()) {
    const invocation = await invokePhase(state, 'validate', pluginId);
    const row = baseRow(state, 'validate', pluginId, invocation);
    if (invocation.failed) {
      row.code = 'hook.validate_error';
      state.rows.push(row);
      appendSkippedAfterValidate(state, index, 'validate handler failed closed');
      return {
        status: 'vetoed',
        pluginId,
        code: 'hook.validate_error',
        message: invocation.message ?? 'validate handler failed',
      };
    }
    collectAttention(state, invocation.result, pluginId);
    const terminal = validateTerminal(invocation.result, pluginId);
    row.outcome = terminal === null ? 'allowed' : 'vetoed';
    if (terminal !== null) row.code = terminal.code;
    state.rows.push(row);
    if (terminal !== null) {
      appendSkippedAfterValidate(state, index, 'validate vetoed the event');
      return terminal;
    }
  }
  return null;
}

function transformFailure(pluginId: string, message: string): Terminal {
  return { status: 'failed', pluginId, code: 'hook.transform_error', message };
}

async function runTransformPhase(state: DispatchState): Promise<Terminal | null> {
  for (const [index, pluginId] of state.ordering.transform.entries()) {
    const inputPayloadHash = canonicalPayloadHash(state.payload);
    const invocation = await invokePhase(state, 'transform', pluginId);
    const row = baseRow(state, 'transform', pluginId, invocation);
    row.inputPayloadHash = inputPayloadHash;
    if (invocation.failed) {
      row.code = 'hook.transform_error';
      state.rows.push(row);
      appendSkippedAfterTransform(state, index, 'transform handler failed closed');
      return transformFailure(pluginId, invocation.message ?? 'transform handler failed');
    }
    collectAttention(state, invocation.result, pluginId);
    if (!plainResultObject(invocation.result)) {
      row.outcome = 'unchanged';
      state.rows.push(row);
      continue;
    }
    const replacement = invocation.result.payload;
    const issue = replacementIssue(state, replacement);
    if (issue !== null) {
      row.code = 'hook.transform_error';
      row.message = issue;
      state.rows.push(row);
      appendSkippedAfterTransform(state, index, 'transform replacement was rejected');
      return transformFailure(pluginId, issue);
    }
    state.payload = deepFreezeJson(replacement as JsonValue);
    row.outcome = 'transformed';
    row.outputPayloadHash = canonicalPayloadHash(state.payload);
    state.rows.push(row);
  }
  return null;
}

async function runObservePhase(state: DispatchState): Promise<void> {
  try {
    for (const pluginId of state.ordering.observe) {
      const invocation = await invokePhase(state, 'observe', pluginId);
      const row = baseRow(state, 'observe', pluginId, invocation);
      if (invocation.failed) {
        row.code = 'hook.observe_error';
        state.rows.push(row);
        continue;
      }
      collectAttention(state, invocation.result, pluginId);
      row.outcome = 'observed';
      state.rows.push(row);
    }
  } catch (err) {
    throw new Error(`observe dispatch invariant failed: ${errorText(err)}`, { cause: err });
  }
}

function makeOccurrence(state: DispatchState, status: HookEventStatus): HookEventOccurrence {
  const occurrence: HookEventOccurrence = {
    eventId: state.eventId,
    slotId: state.slotId,
    depth: state.depth,
    ...(state.emittedBy === undefined ? {} : { emittedBy: state.emittedBy }),
    occurredAt: state.occurredAt,
    repoStateHash: state.repoStateHash,
    originalPayloadHash: state.originalPayloadHash,
    status,
    handlers: state.rows,
    emissionRejections: state.emissionRejections,
  };
  if (status === 'completed') {
    occurrence.finalPayloadHash = canonicalPayloadHash(state.payload);
  }
  return occurrence;
}

function admissionFailure(code: HookDispatchError['code'], message: string): never {
  throw new HookDispatchError(code, message);
}

function admitInitialPayload(
  payload: unknown,
  catalog: HookCatalogEntry | undefined
): { value: JsonValue; hash: string } {
  const admitted = admitJsonPayload(payload);
  if (!admitted.ok) admissionFailure(admitted.code, admitted.reason);
  const issues = phaseContractIssues(catalog, admitted.payload.value);
  if (issues.length > 0) {
    admissionFailure('hook.payload_invalid', issues[0] ?? 'payload violates the catalog contract');
  }
  return { value: admitted.payload.value, hash: admitted.payload.sha256 };
}

interface DispatchStateInput {
  options: HookDispatcherOptions;
  request: HookDispatchRequest;
  contract: EventSlotContract;
  catalog?: HookCatalogEntry;
  admitted: { value: JsonValue; hash: string };
  depth: HookDepth;
}

function dispatchState(input: DispatchStateInput): DispatchState {
  const { options, request, contract, catalog, admitted, depth } = input;
  return {
    options,
    contract,
    ...(catalog === undefined ? {} : { catalog }),
    ordering: lockedOrdering(options.lock, request.slotId),
    eventId: (options.newEventId ?? randomUUID)(),
    slotId: request.slotId,
    depth,
    ...(request.emittedBy === undefined
      ? {}
      : { emittedBy: Object.freeze({ ...request.emittedBy }) }),
    occurredAt: new Date((options.now ?? Date.now)()).toISOString(),
    repoStateHash:
      typeof options.repoStateHash === 'string' ? options.repoStateHash : options.repoStateHash(),
    originalPayloadHash: admitted.hash,
    payload: deepFreezeJson(admitted.value),
    attentionClass: catalog?.attention ?? 'advisory',
    attention: [],
    rows: [],
    emitted: [],
    emissionRejections: [],
  };
}

function baseDispatchResult(
  state: DispatchState,
  status: HookEventStatus,
  journal: HookEventOccurrence,
  priority: { shown: ClassifiedAttentionCandidate[]; suppressed: ClassifiedAttentionCandidate[] }
): HookDispatchResult {
  return {
    eventId: state.eventId,
    slotId: state.slotId,
    status,
    depth: state.depth,
    originalPayloadHash: state.originalPayloadHash,
    attention: state.attention,
    shown: priority.shown,
    suppressed: priority.suppressed,
    emitted: state.emitted,
    emissionRejections: state.emissionRejections,
    journal,
  };
}

function applyCompletedPayload(
  result: HookDispatchResult,
  state: DispatchState,
  journal: HookEventOccurrence
): void {
  if (result.status !== 'completed') return;
  result.payload = state.payload;
  result.finalPayloadHash = journal.finalPayloadHash;
}

function applyTerminalOutcome(result: HookDispatchResult, terminal: Terminal | null): void {
  if (terminal?.status === 'vetoed') {
    result.veto = {
      pluginId: terminal.pluginId,
      code: terminal.code,
      message: terminal.message,
      ...(terminal.details === undefined ? {} : { details: terminal.details }),
    };
  }
  if (terminal?.status === 'failed') {
    result.failure = {
      pluginId: terminal.pluginId,
      code: 'hook.transform_error',
      message: terminal.message,
    };
  }
}

/**
 * Sequential hook dispatcher. It trusts the locked order as a total order and
 * executes it verbatim; an empty table is the designed zero-plugin path, not
 * a failure. A locked validate/transform handler with no executable binding
 * is registered-handler failure and therefore fails closed.
 */
export class HookDispatcher {
  private readonly options: HookDispatcherOptions;
  private readonly priorityRows: readonly StaticPriorityRow[];
  private readonly priorityTableHash: string;

  constructor(options: HookDispatcherOptions) {
    this.options = options;
    const projection = recordValue(options.lock.projections, STATIC_PRIORITY_PROJECTION_KEY);
    const parsed =
      projection === undefined
        ? createStaticPriorityProjection([])
        : parseStaticPriorityProjection(projection);
    this.priorityRows = parsed.rows;
    this.priorityTableHash = parsed.tableHash;
  }

  async dispatch(request: HookDispatchRequest): Promise<HookDispatchResult> {
    const result = await this.dispatchOccurrence(request);
    const pending = [...result.emitted];
    const children: HookDispatchResult[] = [];
    const childFailures: HookChildDrainFailure[] = [];
    for (const emission of pending) {
      let child: HookDispatchResult;
      try {
        child = await this.dispatchOccurrence({
          slotId: emission.slotId,
          payload: emission.payload,
          depth: emission.depth,
          emittedBy: emission.emittedBy,
        });
      } catch (err) {
        childFailures.push({
          slotId: emission.slotId,
          emittedBy: Object.freeze({ ...emission.emittedBy }),
          message: errorText(err),
        });
        continue;
      }
      // Depth-1 emission requests are rejection journal rows, never queue
      // entries. Treat a queued grandchild as a structural invariant breach
      // rather than growing the FIFO beyond the specced causal depth.
      if (child.emitted.length > 0) {
        throw new Error('hook dispatch invariant failed: depth-1 emission was enqueued');
      }
      children.push(child);
    }
    if (children.length > 0) result.children = children;
    if (childFailures.length > 0) result.childFailures = childFailures;
    return result;
  }

  private async dispatchOccurrence(request: HookDispatchRequest): Promise<HookDispatchResult> {
    const contract = contractFor(this.options, request.slotId);
    if (contract === undefined) {
      admissionFailure('hook.event_unknown_slot', `${request.slotId} has no event slot contract`);
    }
    const depth = request.depth ?? 0;
    if ((depth === 0) !== (request.emittedBy === undefined)) {
      throw new TypeError('hook dispatch causal invariant: emittedBy exists exactly at depth 1');
    }
    if (depth > contract.maxReentrancyDepth) {
      admissionFailure(
        'hook.event_depth_rejected',
        `${request.slotId} admits depth at most ${contract.maxReentrancyDepth}`
      );
    }
    const catalog = catalogFor(this.options, request.slotId);
    const admitted = admitInitialPayload(request.payload, catalog);
    const state = dispatchState({
      options: this.options,
      request,
      contract,
      catalog,
      admitted,
      depth,
    });
    if (!SHA256_HEX_PATTERN.test(state.repoStateHash)) {
      throw new TypeError('hook dispatch repoStateHash must be sha256 hex before handlers run');
    }
    return this.runPipeline(state);
  }

  private async runPipeline(state: DispatchState): Promise<HookDispatchResult> {
    const validateTerminalResult = await runValidatePhase(state);
    if (validateTerminalResult !== null) return this.finish(state, validateTerminalResult);
    const transformTerminal = await runTransformPhase(state);
    if (transformTerminal !== null) return this.finish(state, transformTerminal);
    await runObservePhase(state);
    return this.finish(state, null);
  }

  private shadowRecord(
    state: DispatchState,
    priority: { shown: ClassifiedAttentionCandidate[]; suppressed: ClassifiedAttentionCandidate[] }
  ): DecisionShadowRecordInput {
    return {
      eventType: state.slotId,
      repoStateHash: state.repoStateHash,
      tableHash: this.priorityTableHash,
      candidates: state.attention.map(candidate => ({
        messageId: candidate.messageId,
        pluginId: candidate.pluginId,
        severity: candidate.severity,
        class: candidate.classification,
        tokenEstimate: estimateTokens(candidate.text),
      })),
      shown: priority.shown.map(candidate => candidate.messageId),
      suppressed: priority.suppressed.map(candidate => candidate.messageId),
      fallback: null,
    };
  }

  private finish(state: DispatchState, terminal: Terminal | null): HookDispatchResult {
    const status: HookEventStatus = terminal?.status ?? 'completed';
    const journal = makeOccurrence(state, status);
    const priority = resolveStaticPriority({
      table: this.priorityRows,
      eventType: state.slotId,
      candidates: state.attention,
    });
    const shadowAppend = this.options.shadowLog.append(this.shadowRecord(state, priority));
    // The mandatory evidence append happens before optional journal persistence:
    // a broken journal must never erase the fact that this decision was logged.
    this.options.journal?.recordEvent(journal);
    let rotationFailure: HookInfrastructureFailure | undefined;
    if (shadowAppend.rotated !== undefined) {
      try {
        this.options.journal?.recordInfrastructureEvent?.({
          ...shadowAppend.rotated,
          hookEventId: state.eventId,
          slotId: state.slotId,
        });
      } catch (err) {
        // BRO-68 requires rotation to announce itself rather than fail hooks.
        // Journal persistence failure cannot rescind the already-written shadow
        // record or veto the completed pipeline, so the failure is returned as
        // infrastructure provenance instead of being thrown across the hook.
        rotationFailure = {
          ...shadowAppend.rotated,
          hookEventId: state.eventId,
          slotId: state.slotId,
          message: errorText(err),
        };
      }
    }
    const result = baseDispatchResult(state, status, journal, priority);
    if (rotationFailure !== undefined) result.infrastructureFailures = [rotationFailure];
    applyCompletedPayload(result, state, journal);
    applyTerminalOutcome(result, terminal);
    return result;
  }
}
