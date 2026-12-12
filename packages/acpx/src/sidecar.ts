/**
 * The git sidecar — `<sidecars>/<session>.git.json` inside every archive
 * root (spec bro-acpx §3). The export itself is acpx/AHP-owned bytes;
 * the sidecar carries the git-linked provenance a restored import needs
 * to be re-dated and re-audited later: worktree, branch, base/head SHAs,
 * the open-PR reference at archive time, the retention verdict legs, and
 * the archive stamp. `prune` keys off this file — no sidecar, no prune.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RetentionBlocker, RetentionLegs } from '@broject/acp-session';

export const SIDECAR_VERSION = 1;

export interface GitSidecar {
  version: typeof SIDECAR_VERSION;
  /** The session key the export belongs to (`host:sid` or the acpx name). */
  session: string;
  backend: 'jsonl' | 'ahp';
  /** The export file this sidecar audits — basename only; the export lives
   *  in the archive root, so a path would rot on the first move. */
  exportFile: string;
  worktree?: string;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  /** The open PR number blocking/observed at archive time, when probed. */
  pr?: number;
  /** The exact acpx record the export document verified, when acpx wrote it.
   *  Prune prefers this over the lossier ledger sid/name identity. */
  acpxRecordId?: string;
  legs: {
    gitClean: boolean;
    unpushed: boolean;
    prOpen: boolean;
    sessionActive: boolean;
  };
  blockedBy: RetentionBlocker[];
  /** ISO-8601 stamp of the completed export. */
  archivedAt: string;
}

/** A session key rides a file name. URI-component encoding is injective
 *  (unlike replacement sanitization: `a:b_c` and `a_b:c` must never share
 *  a sidecar), keeps ordinary letters and digits readable, and encodes
 *  every path separator into one leaf. The extra encodeURIComponent
 *  exceptions are encoded too so the `%`-escape rule has one spelling. */
export const sanitizeSessionKey = (key: string): string =>
  encodeURIComponent(key).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );

/** The composite coordinate every sidecar derivation needs. Keeping it
 *  as one object prevents dir/session argument transposition at the edge. */
export interface SidecarCoordinate {
  exportDir: string;
  session: string;
}

/** `<exportDir>/sidecars/<session>.git.json` — the one derivation every
 *  reader and the writer share. Sidecars get their own namespace so no
 *  encoded export leaf can collide with provenance for a sibling key. */
export function sidecarPath(coordinate: SidecarCoordinate): string {
  return join(
    coordinate.exportDir,
    'sidecars',
    `${sanitizeSessionKey(coordinate.session)}.git.json`
  );
}

/** Write the sidecar atomically for a local store: serialize to a fresh
 *  sibling, then rename over the final path. A concurrent reader sees the
 *  old complete document or the new complete document — never a truncated
 *  provenance file that prune might mistake for evidence. */
export function writeGitSidecar(exportDir: string, sidecar: GitSidecar): string {
  const path = sidecarPath({ exportDir, session: sidecar.session });
  const sidecarDir = dirname(path);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- sidecarDir is sidecarPath's fixed sidecars namespace under the caller-designated archive root
  mkdirSync(sidecarDir, { recursive: true });
  const temp = join(
    sidecarDir,
    `.${sanitizeSessionKey(sidecar.session)}.git.json.tmp-${process.pid}-${randomUUID()}`
  );
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- temp is confined to the archive sidecars namespace by an encoded single-leaf name
    writeFileSync(temp, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same-directory atomic rename inside the sidecars namespace
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const optionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

const validExportFile = (value: unknown): value is string =>
  nonEmptyString(value) && !value.includes('/') && !value.includes('\\');

const BLOCKERS: readonly RetentionBlocker[] = ['dirty', 'unpushed', 'pr', 'active'];

function validLegs(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.gitClean === 'boolean' &&
    typeof value.unpushed === 'boolean' &&
    typeof value.prOpen === 'boolean' &&
    typeof value.sessionActive === 'boolean'
  );
}

function validBlockedBy(value: unknown): value is RetentionBlocker[] {
  return (
    Array.isArray(value) &&
    value.every(
      blocker => typeof blocker === 'string' && BLOCKERS.includes(blocker as RetentionBlocker)
    )
  );
}

/** Validate the complete sidecar document, not merely its version. Prune
 *  is a deletion path: malformed provenance, a wrong-shaped identity, or
 *  a non-basename export reference is absence of evidence, never evidence. */
const validBackend = (value: unknown): boolean => value === 'jsonl' || value === 'ahp';

const validPr = (value: unknown): boolean =>
  value === undefined || (Number.isInteger(value) && (value as number) >= 1);

const validArchivedAt = (value: unknown): boolean =>
  nonEmptyString(value) && !Number.isNaN(Date.parse(value));

/** Every required shape invariant as one independently named predicate.
 *  Keeping the checks tabular matters here: prune evidence validation is
 *  security-sensitive control flow, and a nested boolean ladder is exactly
 *  where a missing clause hides. */
const SIDECAR_CHECKS: readonly ((value: Record<string, unknown>) => boolean)[] = [
  value => value.version === SIDECAR_VERSION,
  value => nonEmptyString(value.session),
  value => validBackend(value.backend),
  value => validExportFile(value.exportFile),
  value => optionalString(value.worktree),
  value => optionalString(value.branch),
  value => optionalString(value.baseSha),
  value => optionalString(value.headSha),
  value => validPr(value.pr),
  value => value.acpxRecordId === undefined || nonEmptyString(value.acpxRecordId),
  value => validLegs(value.legs),
  value => validBlockedBy(value.blockedBy),
  value => validArchivedAt(value.archivedAt),
];

export function isGitSidecar(value: unknown): value is GitSidecar {
  return isRecord(value) && SIDECAR_CHECKS.every(check => check(value));
}

export function readGitSidecar(path: string): GitSidecar | undefined {
  let raw: unknown;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is the sidecarPath-derived sibling inside the archive dir
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  return isGitSidecar(raw) ? raw : undefined;
}

/** The prune gate's evidence: a parseable, fully-shaped sidecar bound
 *  to the requested session. The caller still owns the non-empty export
 *  check and the export-file identity binding. */
export function sidecarCompletesExport(coordinate: SidecarCoordinate): boolean {
  const sidecar = readGitSidecar(sidecarPath(coordinate));
  return sidecar?.session === coordinate.session;
}

/** Build the sidecar document from the verdict legs the archive run
 *  already computed — one shape, no re-derivation at write time. */
export function gitSidecar(input: {
  session: string;
  backend: 'jsonl' | 'ahp';
  exportFile: string;
  worktree?: string;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  pr?: number;
  acpxRecordId?: string;
  legs: RetentionLegs;
  blockedBy: RetentionBlocker[];
  archivedAt: string;
}): GitSidecar {
  return {
    version: SIDECAR_VERSION,
    session: input.session,
    backend: input.backend,
    exportFile: input.exportFile,
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
    ...(input.headSha === undefined ? {} : { headSha: input.headSha }),
    ...(input.pr === undefined ? {} : { pr: input.pr }),
    ...(input.acpxRecordId === undefined ? {} : { acpxRecordId: input.acpxRecordId }),
    legs: {
      gitClean: input.legs.gitClean,
      unpushed: input.legs.unpushed,
      prOpen: input.legs.prOpen,
      sessionActive: input.legs.sessionActive,
    },
    blockedBy: [...input.blockedBy],
    archivedAt: input.archivedAt,
  };
}

/** The sidecar namespace for one export — `sidecars/` beside it, matching
 *  the canonical write layout; external callers pair exports with
 *  provenance through exactly this derivation. */
export const sidecarDirOf = (exportPath: string): string => join(dirname(exportPath), 'sidecars');
