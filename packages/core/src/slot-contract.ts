/**
 * slot-contract — the three slot contract shapes of BRO-63
 * (specs/facade-arch/BRO-63-slot-contract-resolution.spec.md).
 *
 * Every facade declares its slots as these contracts; no fourth shape may
 * be added without bumping the spec. This module owns the contract fields
 * and their validation only — resolution (setup steps 1–6) and runtime
 * verification are separate slices. Validation here is setup-time input
 * validation, never runtime resolution.
 *
 * Id grammar (spec §Slot contract shapes): the unqualified form is
 * dotted lowercase segments; the qualified form prefixes a registry
 * namespace `@<ns>/<unqualified-id>`. The namespace grammar itself is
 * owned by BRO-65 and shared through `registry-names`.
 *
 * Validation is data-driven rule tables over character-class sets, not
 * regex (the repository safe-validation rule) and not branchy if-chains:
 * each rule is one `{path, message, ok}` row, and the validator is the
 * generic runner over the rows for the contract's shape.
 */
import { isRegistryNamespace } from './registry-names.ts';

export type TrustTier = 'core' | 'verified' | 'org' | 'local' | 'untrusted' | 'distilled';
export type MergeStrategy = 'tagged-union' | 'first-non-empty' | 'concat-dedupe';
export type SlotMode = 'single' | 'multi';

export interface SlotMcpDeclaration {
  /** Command slots are agent-exposed only when the facade explicitly marks
   *  them safe. Queries are read/resource-like by shape and do not use this
   *  bit; leaving it absent on a command closes the MCP write surface. */
  readonly agentSafe?: boolean;
  /** Facade-owned tool prose. Plugin implementation prose never enters the
   *  MCP projection. */
  readonly description?: string;
}

export interface BaseSlotContract {
  /** dotted, lowercase, e.g. "search.provider" — or qualified
   *  `@<ns>/<unqualified-id>` (namespace grammar owned by BRO-65). */
  id: string;
  /** contract version, e.g. "2.1.0". */
  semver: string;
  /** exhaustive — `"single"` IS the exclusivity mechanism; the token
   *  `"exclusive"` must never appear as a mode (BRO-63). */
  supportedModes: SlotMode[];
  /** older contract majors this facade still honors — the explicit
   *  concretization of "shim N-1 within reason". */
  shimMajors?: number[];
  /** Facade declaration consumed by BRO-73's setup-time MCP projection.
   *  This is declarative metadata only; it never activates a plugin. */
  mcp?: SlotMcpDeclaration;
}

export interface CommandSlotContract extends BaseSlotContract {
  shape: 'command';
  timeoutMs: number;
}

export interface QuerySlotContract extends BaseSlotContract {
  shape: 'query';
  merge: MergeStrategy;
  timeoutMs: number;
  onError: 'fail-open-with-provenance' | 'fail-closed';
}

export interface EventSlotContract extends BaseSlotContract {
  shape: 'event';
  phases: ('validate' | 'transform' | 'observe')[];
  maxReentrancyDepth: 0 | 1;
  timeoutMs: number;
}

export type SlotContract = CommandSlotContract | QuerySlotContract | EventSlotContract;

export interface SlotContractIssue {
  path: string;
  message: string;
}

const MERGE_STRATEGIES: readonly string[] = ['tagged-union', 'first-non-empty', 'concat-dedupe'];
const ON_ERROR: readonly string[] = ['fail-open-with-provenance', 'fail-closed'];
const EVENT_PHASES: readonly string[] = ['validate', 'transform', 'observe'];
const SLOT_MODES: readonly string[] = ['single', 'multi'];

/** Character classes as data — membership tests instead of range
 *  arithmetic, so each grammar rule reads as the alphabet it allows. */
const LOWER = new Set('abcdefghijklmnopqrstuvwxyz');
const SEGMENT_CHARS = new Set('abcdefghijklmnopqrstuvwxyz0123456789');

const allIn = (s: string, alphabet: Set<string>): boolean => [...s].every(ch => alphabet.has(ch));

/** One dotted segment: `[a-z]` then `[a-z0-9]*`. */
function isIdSegment(s: string): boolean {
  if (s.length === 0) {
    return false;
  }
  if (!LOWER.has(s[0])) {
    return false;
  }
  return allIn(s, SEGMENT_CHARS);
}

/** BRO-65's registry namespace grammar, shared rather than mirrored here. */
function isNamespace(s: string): boolean {
  return isRegistryNamespace(s);
}

/** Unqualified form: two or more dot-separated segments — the specced
 *  `^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$`. */
function isUnqualifiedId(id: string): boolean {
  const segments = id.split('.');
  return segments.length >= 2 && segments.every(s => isIdSegment(s));
}

/** A slot id in either form — validation applies to the form as written
 *  (BRO-63); uniqueness after namespace expansion is resolution's job. */
export function isSlotId(id: string): boolean {
  if (!id.startsWith('@')) {
    return isUnqualifiedId(id);
  }
  const slash = id.indexOf('/');
  if (slash <= 1) {
    return false;
  }
  return isNamespace(id.slice(1, slash)) && isUnqualifiedId(id.slice(slash + 1));
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Small typed predicates — the rule rows compose these instead of
 *  carrying boolean operator chains inline. */
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const isPositiveFiniteNumber = (v: unknown): boolean =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;

const isNonNegativeIntList = (v: unknown): boolean =>
  Array.isArray(v) && v.every(n => Number.isInteger(n) && (n as number) >= 0);

// membership tests compare the ORIGINAL value, never a String() conversion —
// an array like ["command"] stringifies to a valid token and would pass a
// converted check although the contract's type is wrong. A non-string item
// is malformed, full stop.
const isNonEmptyListOf = (v: unknown, allowed: readonly string[]): boolean =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(item => typeof item === 'string' && allowed.includes(item));

const isOneOf = (v: unknown, allowed: readonly string[]): boolean =>
  typeof v === 'string' && allowed.includes(v);

const validMcpDeclaration = (v: unknown): boolean => {
  if (!isPlainObject(v)) return false;
  const keysOk = Object.keys(v).every(key => ['agentSafe', 'description'].includes(key));
  const agentSafeOk = v.agentSafe === undefined || typeof v.agentSafe === 'boolean';
  const descriptionOk =
    v.description === undefined || (typeof v.description === 'string' && v.description.length > 0);
  return keysOk && agentSafeOk && descriptionOk;
};

interface ContractRule {
  path: string;
  message: string;
  ok: (c: Record<string, unknown>) => boolean;
}

const rule = (path: string, message: string, ok: ContractRule['ok']): ContractRule => ({
  path,
  message,
  ok,
});

/** Base rows apply to all three shapes. `supportedModes` carries two
 *  rows: a non-array value reports the shape row and passes the content
 *  row, so one defect never cascades a second phantom issue. */
const BASE_RULES: ContractRule[] = [
  rule('id', 'must be a valid slot id (dotted lowercase, optionally @ns/-qualified)', c =>
    isNonEmptyString(c.id) ? isSlotId(c.id) : false
  ),
  rule('semver', 'must be a non-empty contract version string', c => isNonEmptyString(c.semver)),
  rule(
    'supportedModes',
    'must be a non-empty exhaustive list',
    c => Array.isArray(c.supportedModes) && c.supportedModes.length > 0
  ),
  rule('supportedModes', 'modes are exactly "single" | "multi" — never "exclusive"', c =>
    Array.isArray(c.supportedModes) ? isNonEmptyListOf(c.supportedModes, SLOT_MODES) : true
  ),
  rule('shimMajors', 'must be a list of non-negative integer majors', c =>
    c.shimMajors === undefined ? true : isNonNegativeIntList(c.shimMajors)
  ),
  rule('timeoutMs', 'must be a positive finite hard bound', c =>
    isPositiveFiniteNumber(c.timeoutMs)
  ),
  rule('mcp', 'must declare only boolean agentSafe and non-empty description', c =>
    c.mcp === undefined ? true : validMcpDeclaration(c.mcp)
  ),
  rule(
    'mcp.agentSafe',
    'is meaningful only on command slot contracts',
    c => c.shape === 'command' || !isPlainObject(c.mcp) || c.mcp.agentSafe === undefined
  ),
  rule(
    'mcp',
    'is meaningful only on command and query slot contracts',
    c => c.shape === 'command' || c.shape === 'query' || c.mcp === undefined
  ),
];

const QUERY_RULES: ContractRule[] = [
  rule('merge', `must be one of ${MERGE_STRATEGIES.join(' | ')}`, c =>
    isOneOf(c.merge, MERGE_STRATEGIES)
  ),
  rule('onError', `must be one of ${ON_ERROR.join(' | ')}`, c => isOneOf(c.onError, ON_ERROR)),
];

const EVENT_RULES: ContractRule[] = [
  rule('phases', `must be a non-empty list drawn from ${EVENT_PHASES.join(' | ')}`, c =>
    isNonEmptyListOf(c.phases, EVENT_PHASES)
  ),
  rule(
    'maxReentrancyDepth',
    'must be 0 or 1',
    c => c.maxReentrancyDepth === 0 || c.maxReentrancyDepth === 1
  ),
];

const SHAPE_RULES: Record<string, ContractRule[]> = {
  command: [],
  query: QUERY_RULES,
  event: EVENT_RULES,
};

const SHAPES = new Set(Object.keys(SHAPE_RULES));

function runRules(c: Record<string, unknown>, rules: ContractRule[]): SlotContractIssue[] {
  return rules.filter(r => !r.ok(c)).map(r => ({ path: r.path, message: r.message }));
}

/** Validate one slot contract as written. Returns issues — empty means
 *  the contract is well-formed. This is setup-time input validation; it
 *  resolves nothing and runs no plugin code. */
export function validateSlotContract(value: unknown): SlotContractIssue[] {
  if (!isPlainObject(value)) {
    return [{ path: '', message: 'contract must be an object' }];
  }
  if (typeof value.shape !== 'string' || !SHAPES.has(value.shape)) {
    return [
      { path: 'shape', message: 'must be exactly "command" | "query" | "event" — no fourth shape' },
    ];
  }
  const shapeRules = Object.getOwnPropertyDescriptor(SHAPE_RULES, value.shape)?.value ?? [];
  return [...runRules(value, BASE_RULES), ...runRules(value, shapeRules)];
}
