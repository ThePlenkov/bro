/**
 * The git sidecar — `<session>.git.json` written next to every archive
 * export (spec bro-acpx §3). The export itself is acpx/AHP-owned bytes;
 * the sidecar carries the git-linked provenance a restored import needs
 * to be re-dated and re-audited later: worktree, branch, base/head SHAs,
 * the open-PR reference at archive time, the retention verdict legs, and
 * the archive stamp. `prune` keys off this file — no sidecar, no prune.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RetentionBlocker, RetentionLegs } from '@broject/acp-session';

export const SIDECAR_VERSION = 1;

export interface GitSidecar {
  version: typeof SIDECAR_VERSION;
  /** The session key the export belongs to (`host:sid` or the acpx name). */
  session: string;
  backend: 'jsonl' | 'ahp';
  /** The export file this sidecar audits — basename only; the sidecar
   *  always sits next to it, so a path would rot on the first move. */
  exportFile: string;
  worktree?: string;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  /** The open PR number blocking/observed at archive time, when probed. */
  pr?: number;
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

/** A session key rides a file name — same sanitization rule the events
 *  journal paths use, so an id can never escape the archive directory. */
export const sanitizeSessionKey = (key: string): string => key.replace(/[^\w.-]/g, '_');

/** `<exportDir>/<session>.git.json` — the one derivation every reader
 *  and the writer share. */
export function sidecarPath(exportDir: string, session: string): string {
  return join(exportDir, `${sanitizeSessionKey(session)}.git.json`);
}

/** Write the sidecar atomically enough for a local store: mkdir the
 *  parent, then write. Returns the path written. */
export function writeGitSidecar(exportDir: string, sidecar: GitSidecar): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- exportDir is the caller-designated archive root; the operator owns it
  mkdirSync(exportDir, { recursive: true });
  const path = sidecarPath(exportDir, sidecar.session);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is confined to the archive dir by sidecarPath's sanitized single-leaf name
  writeFileSync(path, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
  return path;
}

export function readGitSidecar(path: string): GitSidecar | undefined {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is the sidecarPath-derived sibling inside the archive dir
  if (!existsSync(path)) return undefined;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- same confined sidecar path as the existsSync above
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof raw !== 'object' || raw === null) {
      return undefined;
    }
    if ((raw as { version?: unknown }).version !== SIDECAR_VERSION) {
      return undefined;
    }
    return raw as GitSidecar;
  } catch {
    return undefined;
  }
}

/** The prune gate's evidence: a completed export (exists, non-empty is
 *  the caller's check) AND a parseable sidecar naming it. Either missing
 *  or malformed → not complete — prune fails closed. */
export function sidecarCompletesExport(exportDir: string, session: string): boolean {
  return readGitSidecar(sidecarPath(exportDir, session)) !== undefined;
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

/** dirname re-export kept inside the module so callers never re-derive
 *  "next to the export" themselves. */
export const sidecarDirOf = (exportPath: string): string => dirname(exportPath);
