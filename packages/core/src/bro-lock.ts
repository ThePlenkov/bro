/**
 * bro-lock — the `bro.lock` artifact of BRO-63 §bro.lock contents.
 *
 * The lockfile is UTF-8 JSON at `<repo>/.bro/bro.lock` (or
 * `~/.local/state/bro/bro.lock` outside any repository). It is not
 * hand-edited — any modification is re-resolution — and it is written
 * all-or-nothing: the new lockfile goes to a temporary file in the same
 * directory and is atomically renamed into place, so a setup that fails
 * at any step leaves the previous lockfile untouched.
 *
 * Determinism (spec §Setup-time resolution algorithm): the same plugin
 * set, config, and registry state must produce a byte-identical
 * `bro.lock` with exactly one exemption — `generatedAt` is volatile
 * metadata. Byte-identity is defined over the canonical serialization
 * with `generatedAt` excluded; `canonicalLockJson` is the
 * `bro setup --check` comparison surface.
 *
 * This module owns the schema, the canonical serialization, and the
 * atomic writer only. Resolution steps 1–6 that fill a non-empty lock
 * are later beads; a zero-plugin resolution already produces a valid
 * empty lockfile here.
 */
import { ioEnsureParent, ioReadText, ioRename, ioWriteText } from './io.ts';
import { comparePathBytes, type ManifestEntry } from './tree-manifest.ts';
import type { SlotMode, TrustTier } from './slot-contract.ts';

export interface LockedPlugin {
  version: string;
  /** registry source id or filesystem path. */
  origin: string;
  trustTier: TrustTier;
  /** sha256 hex of the file-tree manifest. */
  treeHash: string;
  /** embedded in full — the lockfile is self-contained and runtime
   *  never needs the registry to verify integrity. */
  manifest: ManifestEntry[];
}

export interface LockedSlot {
  mode: SlotMode;
  /** plugin refs in resolved dispatch order. */
  active: string[];
  disabled: { plugin: string; code: string; reason: string }[];
}

export interface LockedHookOrdering {
  validate: string[];
  /** total order from setup step 6. */
  transform: string[];
  observe: string[];
}

export interface BroLock {
  lockVersion: 1;
  /** RFC 3339 — volatile metadata, excluded from byte-identity. */
  generatedAt: string;
  /** bootstrap-core version that ran setup. */
  coreVersion: string;
  /** key: fully-namespaced plugin ref. */
  plugins: Record<string, LockedPlugin>;
  /** key: fully-namespaced slot id. */
  slots: Record<string, LockedSlot>;
  /** key: event slot id. */
  hooks: Record<string, LockedHookOrdering>;
  /** operator rebinding, per BRO-65. */
  aliases: Record<string, string>;
  configHashes: { global?: string; project?: string; local?: string };
  projectConfigTrusted: boolean;
  /** namespaced child-spec outputs (`"bro-68.priorityTable"`, …).
   *  Unknown keys are preserved verbatim across setups. */
  projections: Record<string, unknown>;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const jsonIndent = (depth: number): string => '  '.repeat(depth);

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

/** Emit JSON text directly instead of asking `JSON.stringify` to traverse
 *  plain objects. JavaScript object order is not insertion order for
 *  integer-like keys (`"2"` before `"10"`), while the lock contract is
 *  UTF-8 byte order for every key. Arrays keep their order — ordering
 *  there is semantics (dispatch order), not noise. */
function emitJsonArray(values: unknown[], depth: number): string {
  if (values.length === 0) return '[]';
  const rows = [...values].map(
    value => `${jsonIndent(depth + 1)}${emitJsonValue(value, depth + 1) ?? 'null'}`
  );
  return `[\n${rows.join(',\n')}\n${jsonIndent(depth)}]`;
}

function emitJsonObjectRows(value: Record<string, unknown>, depth: number): string[] {
  return Object.entries(value)
    .sort(([a], [b]) => comparePathBytes(a, b))
    .flatMap(([key, field]) => {
      const emitted = emitJsonValue(field, depth + 1);
      return emitted === undefined
        ? []
        : [`${jsonIndent(depth + 1)}${JSON.stringify(key)}: ${emitted}`];
    });
}

function emitJsonObject(value: Record<string, unknown>, depth: number): string {
  const rows = emitJsonObjectRows(value, depth);
  if (rows.length === 0) return '{}';
  return `{\n${rows.join(',\n')}\n${jsonIndent(depth)}}`;
}

function emitJsonValue(value: unknown, depth: number): string | undefined {
  if (isJsonOmitted(value)) return undefined;
  if (Array.isArray(value)) return emitJsonArray(value, depth);
  if (isPlainObject(value)) return emitJsonObject(value, depth);
  return JSON.stringify(value);
}

/** Canonical JSON emission shared with every byte-ordered artifact in the
 *  trust family: byte-sorted keys at every depth — including integer-like
 *  keys, which JavaScript object order would otherwise reorder — two-space
 *  indent, no trailing newline. */
export function canonicalJson(value: unknown): string {
  return emitJsonValue(value, 0) ?? 'null';
}

/** Canonical serialization of a lockfile: byte-sorted keys, two-space
 *  indent, trailing newline. Deterministic by construction — the same
 *  logical lock serializes byte-identically on every write. */
export function serializeBroLock(lock: BroLock): string {
  return `${canonicalJson(lock)}\n`;
}

/** The `bro setup --check` comparison surface: canonical serialization
 *  with the volatile `generatedAt` excluded (spec: byte-identity is
 *  defined over exactly this). */
export function canonicalLockJson(lock: BroLock): string {
  const stable: Record<string, unknown> = { ...lock };
  // the field is excluded, not blanked — comparison must not depend on
  // how a writer chose to represent volatility.
  delete stable.generatedAt;
  return `${canonicalJson(stable)}\n`;
}

/** The empty resolution envelope: empty plugins, slots, hooks, aliases,
 *  config hashes, and projections. BRO-67 resolution populates the core
 *  catalog's empty hook tables over this envelope; with zero plugins every
 *  table remains empty and bootstrap-core must boot green from exactly that
 *  state (BRO-62 inv. 5). */
export function createEmptyLock(coreVersion: string, generatedAt?: string): BroLock {
  return {
    lockVersion: 1,
    generatedAt: generatedAt ?? new Date().toISOString(),
    coreVersion,
    plugins: {},
    slots: {},
    hooks: {},
    aliases: {},
    configHashes: {},
    projectConfigTrusted: false,
    projections: {},
  };
}

/** Write the lockfile all-or-nothing: serialize to a temporary file in
 *  the same directory (same filesystem — rename stays atomic) and rename
 *  it into place. A crash anywhere before the rename leaves the previous
 *  lockfile untouched; the temp file is the only debris. */
export function writeBroLockAtomic(path: string, lock: BroLock): void {
  ioEnsureParent(path);
  const tmp = `${path}.tmp-${process.pid}`;
  ioWriteText(tmp, serializeBroLock(lock));
  ioRename(tmp, path);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Lockfile reads are request-shaped like the runtime verifier's other
 *  artifact operations: the path is operator input, and future location
 *  provenance can join the request without another positional signature. */
export interface BroLockReadRequest {
  path: string;
}

export type BroLockReadResult =
  { status: 'ok'; lock: BroLock } | { status: 'missing' } | { status: 'invalid'; reason: string };

function readErrorStatus(err: unknown): BroLockReadResult {
  const code =
    typeof err === 'object' && err !== null
      ? Object.getOwnPropertyDescriptor(err, 'code')?.value
      : undefined;
  return code === 'ENOENT'
    ? { status: 'missing' }
    : { status: 'invalid', reason: `unreadable lockfile: ${errorMessage(err)}` };
}

/** Read a lockfile with the missing/invalid distinction intact. Runtime
 *  needs that distinction: absence is the specced zero-plugin state, while
 *  malformed or unreadable JSON is a corrupt local artifact. Validation here
 *  is intentionally limited to the lock envelope; the runtime verifier owns
 *  the full v1 shape. */
export function readBroLockDetailed(request: BroLockReadRequest): BroLockReadResult {
  let text: string;
  try {
    text = ioReadText(request.path);
  } catch (err) {
    return readErrorStatus(err);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed) && parsed.lockVersion === 1) {
      return { status: 'ok', lock: parsed as unknown as BroLock };
    }
    return { status: 'invalid', reason: 'not a lockVersion 1 bro.lock object' };
  } catch {
    // Parser diagnostics may quote the malicious or corrupt input. The
    // public invalid-lock reason deliberately carries only the defect
    // class; byte provenance belongs in an operator-local debug artifact,
    // not in a diagnostic that a host may render or forward.
    return { status: 'invalid', reason: 'invalid JSON' };
  }
}

/** Read a lockfile back. Returns null when the file is absent or not a
 *  lockfile at all — both are zero-plugin runtime states, never crashes.
 *  Shape validation beyond `lockVersion` belongs to the runtime verifier. */
export function readBroLock(path: string): BroLock | null {
  const result = readBroLockDetailed({ path });
  return result.status === 'ok' ? result.lock : null;
}
