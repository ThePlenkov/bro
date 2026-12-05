/**
 * Standing judge delegation on the customer channel
 * (specs/BRO-21-ship.spec.md §Interview contract — standing
 * delegation, R3). `--delegate judge[=<stage>,…]` answers the
 * `judge` option in advance — for every question, or only the listed
 * stages — and is recorded as a customer-signed `delegation` record
 * on the run's channel (`<run_id>.customer.jsonl`, the channel
 * `bro pipeline accept`/`answer` already write; ship adds no second
 * channel).
 *
 * Trust is the verdict's: the record binds only when `by` equals the
 * run's recorded customer, and — when a channel key is configured —
 * its `signature` verifies over `runId|item|delegation|digest({
 * delegate, stages})|by|ts`. In keyed mode a worker can read the
 * customer label off the journal but not the key, so it cannot write
 * a binding delegation. Unkeyed mode only label-checks `by` — the
 * label does not authenticate the writer, so it relies on trusted
 * channel writers (the same limit as unkeyed verdicts). The LATEST delegation row wins (`none` revokes); an
 * invalid latest row resolves `invalid`, never falls back to an
 * earlier one — the customer re-decides.
 */
import {
  type CustomerDelegation,
  contentDigest,
  delegationDigest,
  recordSignatureValid,
  signCustomerRecord,
} from './customer.ts';
import { TERMINAL_ACTIONS } from './formula.ts';

/** The parsed `--delegate` value. */
export interface DelegationSpec {
  delegate: 'judge' | 'none';
  /** the delegated stages — absent means every stage */
  stages?: string[];
}

/** A `--delegate` value or a delegation record that cannot be
 *  honored — invalid input fails loud. */
export class DelegationError extends Error {
  override name = 'DelegationError';
}

const TERMINAL: ReadonlySet<string> = new Set<string>(TERMINAL_ACTIONS);

/** A delegable stage name — the formula's own stage-name contract
 *  (formula.ts `stageName`: any non-empty string that is not a
 *  terminal action, so `g3_review` and `QA` are stages), narrowed
 *  only by what the `judge=<stage>,…` list syntax cannot carry: the
 *  `,` separator and the edge whitespace the parser trims. */
const isStageName = (s: unknown): s is string =>
  typeof s === 'string' && s !== '' && s.trim() === s && !s.includes(',') && !TERMINAL.has(s);

function parseStages(list: string): string[] {
  const stages = list.split(',').map(s => s.trim());
  const bad = stages.filter(s => !isStageName(s));
  if (bad.length > 0) {
    throw new DelegationError(
      '--delegate: stage names must be non-empty formula stage names, never a terminal ' +
        `action (${TERMINAL_ACTIONS.join('|')}) — got ${JSON.stringify(bad)}`
    );
  }
  if (new Set(stages).size !== stages.length) {
    throw new DelegationError(`--delegate: duplicate stage in ${JSON.stringify(list)}`);
  }
  return stages;
}

/** `judge` | `judge=<stage>,…` | `none` → a {@link DelegationSpec};
 *  anything else throws. */
export function parseDelegateSpec(raw: string): DelegationSpec {
  const v = raw.trim();
  if (v === 'judge' || v === 'none') {
    return { delegate: v };
  }
  if (v.startsWith('judge=')) {
    return { delegate: 'judge', stages: parseStages(v.slice('judge='.length)) };
  }
  throw new DelegationError(
    `--delegate must be judge, judge=<stage>,… or none — got ${JSON.stringify(raw)}`
  );
}

/** What a delegation record is written for. `key` present → the
 *  record carries its MAC. */
export interface DelegationRecordInput {
  runId: string;
  item: string;
  spec: DelegationSpec;
  by: string;
  /** parent lineage when the ship machinery derives the row — signed
   *  into the record so it cannot be stripped without breaking the MAC */
  inheritedFrom?: { run: string; item: string };
  key?: string;
  ts?: string;
}

/** The channel record `bro pipeline delegate` appends — signed when a
 *  channel key resolved. */
export function delegationRecord(input: DelegationRecordInput): CustomerDelegation {
  if (input.by.trim() === '') {
    throw new DelegationError('delegation: the signer is empty');
  }
  const ts = input.ts ?? new Date().toISOString();
  const { delegate, stages } = input.spec;
  const inheritedFrom = input.inheritedFrom;
  const rec: CustomerDelegation = {
    kind: 'delegation',
    item: input.item,
    delegate,
    ...(stages !== undefined ? { stages } : {}),
    by: input.by,
    ...(inheritedFrom !== undefined ? { inherited_from: inheritedFrom } : {}),
    ts,
  };
  if (input.key !== undefined) {
    rec.signature = signCustomerRecord(input.key, {
      runId: input.runId,
      item: input.item,
      kind: 'delegation',
      content: delegationDigest({
        delegate,
        stages,
        inherited_from: inheritedFrom,
      }),
      signer: input.by,
      ts,
    });
  }
  return rec;
}

/** Who asks — the run, item and stage a question belongs to, the
 *  run's recorded customer and the channel key (undefined → the
 *  unsigned label-check mode). */
export interface DelegationQuery {
  runId: string;
  item: string;
  stage: string;
  customer: string | undefined;
  key: string | undefined;
}

/** The delegation in force for one question. `fingerprint` is the
 *  content hash of the latest delegation row itself — the identity a
 *  consumer journals when it acts on (or hands back) that row, so the
 *  same row is consumed once while ANY newly appended row — valid or
 *  not, whatever its `ts` claims — is evaluated afresh. */
export type DelegationStatus =
  | { status: 'none' }
  | { status: 'active'; record: CustomerDelegation; fingerprint: string }
  | { status: 'invalid'; detail: string; fingerprint: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isStageList = (v: unknown): boolean =>
  Array.isArray(v) && v.length > 0 && v.every(isStageName);

/** One record rule — `ok` passes the row, `why` is the complaint. */
interface DelegationRule {
  ok: (q: DelegationQuery, raw: Record<string, unknown>) => boolean;
  why: (q: DelegationQuery, raw: Record<string, unknown>) => string;
}

const DELEGATES: ReadonlySet<unknown> = new Set(['judge', 'none']);

/** A signed inheritance marker — present it must name non-empty parent
 *  run and item ids; malformed lineage is invalid input, never ignored. */
const validInheritance = (v: unknown): boolean => {
  if (!isRecord(v)) return false;
  return typeof v.run === 'string' && v.run !== '' && typeof v.item === 'string' && v.item !== '';
};

const RULES: readonly DelegationRule[] = [
  {
    ok: (_q, raw) => typeof raw.ts === 'string' && Number.isFinite(Date.parse(raw.ts)),
    why: () => 'delegation ts is missing or unparseable',
  },
  {
    ok: (q, raw) => raw.item === q.item,
    why: (q, raw) =>
      `delegation names item ${JSON.stringify(raw.item)} — this run's item is ${JSON.stringify(q.item)}`,
  },
  {
    ok: (_q, raw) => DELEGATES.has(raw.delegate),
    why: (_q, raw) => `delegate ${JSON.stringify(raw.delegate)} is not judge|none`,
  },
  {
    ok: (_q, raw) => raw.stages === undefined || isStageList(raw.stages),
    why: () => 'stages must be a non-empty list of stage names when present',
  },
  {
    ok: (_q, raw) => typeof raw.by === 'string' && raw.by !== '',
    why: () => 'by is missing or empty',
  },
  {
    ok: (_q, raw) => raw.inherited_from === undefined || validInheritance(raw.inherited_from),
    why: () => 'inherited_from must name a non-empty parent run and item when present',
  },
  {
    ok: (q, raw) =>
      q.key === undefined || recordSignatureValid({ key: q.key, runId: q.runId, record: raw }),
    why: () =>
      'delegation signature does not verify under the channel key — forged input or a rotated key',
  },
  {
    ok: (q, raw) => q.customer !== undefined && raw.by === q.customer,
    why: (q, raw) =>
      `delegation signed by ${JSON.stringify(raw.by)} — run customer is ${JSON.stringify(q.customer)}`,
  },
];

/** A delegation row — the record shape the channel scan narrows on. */
const isDelegationRow = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && v.kind === 'delegation';

/** The latest delegation row — LAST wins, like verdicts. */
function latestDelegation(rows: readonly unknown[]): Record<string, unknown> | undefined {
  // reversed-copy scan: no indexed access (scanner-safe), ES2022-clean
  for (const v of [...rows].reverse()) {
    if (isDelegationRow(v)) {
      return v;
    }
  }
  return undefined;
}

/** Does the channel carry any delegation record? — the wake signal a
 *  parked gate re-asks on. */
export const hasDelegation = (rows: readonly unknown[]): boolean =>
  latestDelegation(rows) !== undefined;

/** A delegation row's identity — sha256 over the canonical JSON of
 *  its fields in sorted key order (never a bare concat), so two rows
 *  differing in any field — `ts`, `signature`, `stages` — differ. */
export const delegationFingerprint = (raw: Record<string, unknown>): string =>
  // object keys are unique — the comparator never sees a tie
  contentDigest(Object.entries(raw).sort(([a], [b]) => (a < b ? -1 : 1)));

/** The consumption stamp a handback detail ends with — the
 *  fingerprint of the delegation row it consumed. Identity, not time:
 *  a row's `ts` is self-asserted text (unparseable, or backdated by a
 *  worker), so a freshness compare on it would let a NEW row read as
 *  already consumed and stall silently. */
export const delegationStamp = (fingerprint: string): string => ` [delegation ${fingerprint}]`;

/** The stamp of the channel's latest delegation row, when one exists —
 *  the baseline an alert journals so a row that already existed when
 *  the run parked cannot masquerade as fresh customer input. */
export const latestDelegationStamp = (rows: readonly unknown[]): string | undefined => {
  const raw = latestDelegation(rows);
  return raw === undefined ? undefined : delegationStamp(delegationFingerprint(raw));
};

/** Did the handback whose detail is `detail` consume the channel's
 *  latest delegation row? False once a different row is appended,
 *  whatever its `ts` claims; true with no delegation row at all
 *  (nothing unconsumed). The waker's repair signal for handbacks. */
export function latestDelegationConsumed(rows: readonly unknown[], detail: string): boolean {
  const raw = latestDelegation(rows);
  return raw === undefined || detail.endsWith(delegationStamp(delegationFingerprint(raw)));
}

/** The delegation in force for `q.stage` — the latest delegation
 *  row, validated (shape → MAC → signer). `none`, a revoke, or a
 *  delegation that does not list the stage resolve `none`; a row that
 *  fails any rule resolves `invalid` (it never falls back to an
 *  earlier row — the customer re-decides). */
export function resolveDelegation(rows: readonly unknown[], q: DelegationQuery): DelegationStatus {
  const raw = latestDelegation(rows);
  if (raw === undefined) {
    return { status: 'none' };
  }
  const fingerprint = delegationFingerprint(raw);
  const detail = ruleFailure(q, raw);
  if (detail !== undefined) {
    return { status: 'invalid', detail, fingerprint };
  }
  const record = raw as unknown as CustomerDelegation;
  return coversStage(record, q.stage)
    ? { status: 'active', record, fingerprint }
    : { status: 'none' };
}

/** The first rule a delegation row breaks, in RULES order (ts
 *  first — an unparseable stamp is reported before any other rule). */
function ruleFailure(q: DelegationQuery, raw: Record<string, unknown>): string | undefined {
  return RULES.find(rule => !rule.ok(q, raw))?.why(q, raw);
}

/** The latest delegation row validated WITHOUT stage coverage — the
 *  inheritance read (bro-7ppcu): a ship run's standing delegation is
 *  the customer's authority grant for the whole run, so a fanout
 *  child derives its own channel record from it. Stage names are the
 *  child's formula's to interpret (the derivative copies `stages`
 *  verbatim and the child's own resolveDelegation matches per stage),
 *  so coverage cannot be decided here. Returns the record only when
 *  every non-stage rule passes AND it delegates `judge` — absent,
 *  revoked, or invalid (a forgery, a rotated key, a wrong signer) all
 *  read as "nothing to inherit": an invalid row is never propagated
 *  into a child channel, and never silently falls back to an earlier
 *  one. */
export function activeDelegation(
  rows: readonly unknown[],
  q: Omit<DelegationQuery, 'stage'>
): CustomerDelegation | undefined {
  const raw = latestDelegation(rows);
  if (raw === undefined) {
    return undefined;
  }
  if (ruleFailure({ ...q, stage: '' }, raw) !== undefined) {
    return undefined;
  }
  const record = raw as unknown as CustomerDelegation;
  return record.delegate === 'judge' ? record : undefined;
}

/** A valid record delegates `stage` — not a revoke, and either
 *  unscoped or listing the stage. */
const coversStage = (record: CustomerDelegation, stage: string): boolean =>
  record.delegate === 'judge' && (record.stages === undefined || record.stages.includes(stage));
