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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { compareCodeUnits } from './compare.ts';
import type { ManifestEntry } from './tree-manifest.ts';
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

/** Recursively rebuild plain objects with keys in byte order, so the
 *  serialization has no key-ordering freedom. Arrays keep their order —
 *  ordering there is semantics (dispatch order), not noise. */
function sortedDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => sortedDeep(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([key, val]) => [key, sortedDeep(val)])
  );
}

/** Canonical serialization of a lockfile: sorted keys, two-space indent,
 *  trailing newline. Deterministic by construction — the same logical
 *  lock serializes byte-identically on every write. */
export function serializeBroLock(lock: BroLock): string {
  return `${JSON.stringify(sortedDeep(lock), null, 2)}\n`;
}

/** The `bro setup --check` comparison surface: canonical serialization
 *  with the volatile `generatedAt` excluded (spec: byte-identity is
 *  defined over exactly this). */
export function canonicalLockJson(lock: BroLock): string {
  const stable: Record<string, unknown> = { ...lock };
  // the field is excluded, not blanked — comparison must not depend on
  // how a writer chose to represent volatility.
  delete stable.generatedAt;
  return `${JSON.stringify(sortedDeep(stable), null, 2)}\n`;
}

/** A zero-plugin resolution is a valid lockfile: empty plugins, slots,
 *  hooks, aliases, config hashes, and projections. Bootstrap-core with
 *  zero plugins must boot green off exactly this shape (BRO-62 inv. 5). */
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
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the lockfile path is operator-owned setup plumbing (`.bro/bro.lock` under the caller-resolved root), never plugin-controlled input
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- tmp derives from that same operator-owned path plus a fixed suffix
  writeFileSync(tmp, serializeBroLock(lock), 'utf8');
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- both ends of the rename are the operator-owned lockfile and its own temp sibling; same-directory rename is the atomicity contract
  renameSync(tmp, path);
}

/** Read a lockfile back. Returns null when the file is absent or not a
 *  lockfile at all — a missing lockfile is a runtime state
 *  (`lockfile.missing`), not a crash. Shape validation beyond
 *  `lockVersion` belongs to the runtime-verifier slice. */
export function readBroLock(path: string): BroLock | null {
  let text: string;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same operator-owned lockfile path as the writer
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed) && parsed.lockVersion === 1) {
      return parsed as unknown as BroLock;
    }
    return null;
  } catch {
    return null;
  }
}
