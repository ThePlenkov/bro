/**
 * refs/bro/data — artifact sync on a standalone data ref.
 *
 * Git-memory artifacts (the review-debt ledger, evidence packs, future
 * plugin state) live on an orphan ref OUTSIDE refs/heads, so they never
 * appear in MR diffs or reviewer context. All writes go through plumbing
 * with a private GIT_INDEX_FILE — the worktree and the user's index are
 * never touched. The synced set is untracked+ignored files only
 * (`ls-files -o -i --exclude-standard`): tracked repo content can't
 * leak into the data ref by construction.
 */
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fchmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { git, gitTry } from './git.ts';

export const DATA_REF = 'refs/bro/data';

let materializeTempCounter = 0;

function g(root: string, args: string[], input?: string): string {
  const proc = execFileSync('git', ['-C', root, ...args], {
    // NOSONAR — git PATH lookup is the contract (same as gh/bd)
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return proc.trim();
}

/** Untrimmed read — file contents must survive byte-for-byte. */
function gRaw(root: string, args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    // NOSONAR — PATH contract
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/** Resolve the repo root for cwd, or null outside a worktree. */
export function dataRefRoot(cwd: string = process.cwd()): string | null {
  const r = gitTry(['-C', cwd, 'rev-parse', '--show-toplevel']);
  return r.code === 0 ? r.out.trim() : null;
}

function refSha(root: string, ref: string): string | null {
  const r = gitTry(['-C', root, 'rev-parse', '--verify', '--quiet', ref]);
  return r.code === 0 ? r.out.trim() : null;
}

/** All git ops share one throwaway index bound to the repo root —
 *  created empty per call so a crashed process can't leave a half-staged
 *  private index behind. */
function withIndex<T>(root: string, fn: (ix: (args: string[], input?: string) => string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'bro-dataref-'));
  const indexPath = join(dir, 'index');
  const ix = (args: string[], input?: string): string =>
    execFileSync('git', ['-C', root, ...args], {
      // NOSONAR — PATH contract
      encoding: 'utf8',
      input,
      env: { ...process.env, GIT_INDEX_FILE: indexPath },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  try {
    return fn(ix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function nearestExistingPath(path: string): string {
  let current = path;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- walks the already root-contained lexical parent chain
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

function insideRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

interface TreeEntry {
  mode: string;
  sha: string;
}

/** `git ls-tree -rz` → path → {mode, sha}. */
function treeEntries(root: string, sha: string): Map<string, TreeEntry> {
  const out = g(root, ['ls-tree', '-rz', sha]);
  const map = new Map<string, TreeEntry>();
  for (const rec of out.split('\0')) {
    if (rec === '') {
      continue;
    }
    const tab = rec.indexOf('\t');
    const [mode, , sha] = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    if (tab === -1 || !mode || !sha || !path) {
      throw new Error(`malformed ls-tree record: ${JSON.stringify(rec.slice(0, 60))}`);
    }
    map.set(path, { mode, sha });
  }
  return map;
}

/** Line-union merge for append-only JSONL — order preserved, dupes dropped. */
function unionJsonl(a: string, b: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of `${a}\n${b}`.split('\n')) {
    const t = line.trim();
    if (t === '' || seen.has(t)) {
      continue;
    }
    seen.add(t);
    out.push(t);
  }
  return `${out.join('\n')}\n`;
}

/** Tree-level merge of two data-ref heads: .jsonl unions by line, every
 *  other conflict resolves to ours — regenerated artifacts (summaries,
 *  indexes) are safe to clobber and the JSONL holds the real history. */
function mergeDataHeads(root: string, ref: string, ours: string, theirs: string): void {
  const a = treeEntries(root, ours);
  const merged = new Map(a);
  for (const [path, e] of treeEntries(root, theirs)) {
    const cur = merged.get(path);
    if (!cur) {
      merged.set(path, e);
      continue;
    }
    if (cur.sha !== e.sha && path.endsWith('.jsonl')) {
      const union = unionJsonl(
        g(root, ['show', `${ours}:${path}`]),
        g(root, ['show', `${theirs}:${path}`])
      );
      merged.set(path, { mode: '100644', sha: g(root, ['hash-object', '-w', '--stdin'], union) });
    }
  }
  const tree = withIndex(root, ix => {
    ix(['read-tree', '--empty']);
    let info = '';
    for (const [path, e] of merged) {
      info += `${e.mode} ${e.sha}\t${path}\0`;
    }
    ix(['update-index', '-z', '--index-info'], info);
    return ix(['write-tree']);
  });
  const commit = g(root, [
    'commit-tree',
    tree,
    '-p',
    ours,
    '-p',
    theirs,
    '-m',
    'bro data: merge replicas',
  ]);
  g(root, ['update-ref', ref, commit, ours]);
}

/**
 * Commit the untracked+ignored files under relDir to the data ref.
 * Returns the ref head (existing sha when the tree didn't change, null
 * when there's nothing to sync).
 */
export function dataRefCommit(
  root: string,
  relDir: string,
  message: string,
  ref: string = DATA_REF
): string | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    const base = refSha(root, ref);
    const result = withIndex(root, ix => {
      ix(base ? ['read-tree', base] : ['read-tree', '--empty']);
      const files = ix(['ls-files', '-o', '-i', '--exclude-standard', '-z', '--', relDir])
        .split('\0')
        .filter(f => f !== '');
      // index entries under relDir that vanished from disk are deletions
      const staged = new Set(ix(['ls-files', '-z', '--', relDir]).split('\0').filter(Boolean));
      for (const f of files) {
        ix(['update-index', '--add', '--', f]);
        staged.delete(f);
      }
      for (const gone of staged) {
        ix(['update-index', '--remove', '--', gone]);
      }
      if (files.length === 0 && staged.size === 0 && base === null) {
        return null; // nothing to sync and no ref yet — don't commit an empty tree
      }
      return ix(['write-tree']);
    });
    if (result === null) {
      return null;
    }
    const baseTree = base === null ? null : g(root, ['rev-parse', `${base}^{tree}`]);
    if (result === baseTree) {
      return base; // tree unchanged — no new commit
    }
    const commit = g(root, ['commit-tree', result, ...(base ? ['-p', base] : []), '-m', message]);
    const cas = gitTry(['-C', root, 'update-ref', ref, commit, base ?? '']);
    if (cas.code === 0) {
      return commit;
    }
    // a local writer moved the ref mid-commit — rebase our tree on it
  }
  return refSha(root, ref);
}

/**
 * Push the data ref with CAS retry. A rejected push means a replica won
 * the race: fetch it, merge trees (JSONL union), retry. Returns false on
 * offline/no-remote after bounded attempts — callers treat sync as
 * best-effort and warn, never fail the command.
 */
export function dataRefPush(
  root: string,
  remote: string = 'origin',
  ref: string = DATA_REF
): string | false {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ours = refSha(root, ref);
    if (ours && gitTry(['-C', root, 'push', '--', remote, `${ours}:${ref}`]).code === 0) {
      return ours;
    }
    const fetch = gitTry(['-C', root, 'fetch', '--', remote, ref]);
    if (fetch.code !== 0) {
      return false; // remote has no data ref (or offline) and push still failed
    }
    const theirs = g(root, ['rev-parse', 'FETCH_HEAD']);
    const current = refSha(root, ref);
    if (current === null) {
      return false;
    }
    // They may already be contained in ours (spurious reject) — retry push.
    if (gitTry(['-C', root, 'merge-base', '--is-ancestor', theirs, current]).code !== 0) {
      mergeDataHeads(root, ref, current, theirs);
    }
  }
  return false;
}

interface MaterializeContext {
  root: string;
  ref: string;
  realRoot: string;
  tracked: ReadonlySet<string>;
}

function materializeDest(root: string, path: string, tracked: ReadonlySet<string>): string | null {
  // hostile remote: '..' segments in tree names could escape the root
  const dest = resolve(root, path);
  if (dest !== root && !dest.startsWith(root + sep)) {
    console.error(`warning: skipping out-of-root data ref path: ${path}`);
    return null;
  }
  const normalizedPath = relative(root, dest).split(sep).join('/');
  if (normalizedPath.split('/').includes('.git')) {
    console.error(`warning: skipping git-metadata path in data ref: ${path}`);
    return null;
  }
  if (tracked.has(normalizedPath)) {
    console.error(`warning: skipping tracked path in data ref: ${path}`);
    return null;
  }
  return dest;
}

function prepareParentDir(dest: string, realRoot: string, path: string): string | null {
  const parentDir = dirname(dest);
  // Validate the nearest existing ancestor BEFORE mkdir: a symlinked
  // parent must not receive new directories outside the checkout.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- canonicalizes the already root-contained parent before comparing
  const realAnchor = realpathSync(nearestExistingPath(parentDir));
  if (!insideRoot(realAnchor, realRoot)) {
    console.error(`warning: skipping data ref path through symlinked dir: ${path}`);
    return null;
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- dest passed lexical and nearest-ancestor containment checks
  mkdirSync(parentDir, { recursive: true });
  // lexical check isn't enough — a symlinked parent dir still writes
  // outside the worktree, so verify the real parent after creation too
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- canonicalizes the already root-contained parent before comparing
  const realParent = realpathSync(parentDir);
  if (!insideRoot(realParent, realRoot)) {
    console.error(`warning: skipping data ref path through symlinked dir: ${path}`);
    return null;
  }
  return parentDir;
}

function writeReplacement(data: string, dest: string, parentDir: string): void {
  const tmp = join(parentDir, `.dataref-${process.pid}-${materializeTempCounter++}.tmp`);
  let fd: number | undefined;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- tmp is a fresh sibling inside the validated parent
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- inspects the destination leaf without following a symlink so replacement preserves regular-file permissions only
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing?.isFile() === true) {
      fchmodSync(fd, existing.mode & 0o777);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- descriptor belongs to the guarded O_EXCL temporary sibling
    writeFileSync(fd, data);
    closeSync(fd);
    fd = undefined;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- destination is root-contained; rename replaces rather than follows a leaf symlink
    renameSync(tmp, dest);
  } catch (error) {
    if (fd !== undefined) {
      closeSync(fd);
    }
    rmSync(tmp, { force: true });
    throw error;
  }
}

function materializeEntry(ctx: MaterializeContext, path: string): boolean {
  const { root, ref, realRoot, tracked } = ctx;
  const dest = materializeDest(root, path, tracked);
  if (dest === null) {
    return false;
  }
  const parentDir = prepareParentDir(dest, realRoot, path);
  if (parentDir === null) {
    return false;
  }
  // Read before touching the destination: a git-show failure must never
  // truncate the artifact already on disk. Write through a same-directory
  // temporary file and rename it over the leaf — rename replaces a hostile
  // symlink itself instead of following it, on every supported platform.
  const data = gRaw(root, ['show', `${ref}:${path}`]);
  writeReplacement(data, dest, parentDir);
  return true;
}

/**
 * Pull the remote data ref and write its files under the worktree —
 * restores artifacts on a fresh clone. Local-only files are left alone;
 * the ref is the truth for everything it contains. Returns the number of
 * files written, -1 when the remote answers but has no such ref (the
 * empty-restore case — nothing to pull), or -2 when the remote can't be
 * reached at all. A bare fetch conflates the two into one error, so the
 * ls-remote probe asks the question first.
 */
export function dataRefPull(
  root: string,
  remote: string = 'origin',
  ref: string = DATA_REF
): number {
  const probe = gitTry(['-C', root, 'ls-remote', '--', remote, ref]);
  if (probe.code !== 0) {
    return -2;
  }
  if (probe.out.trim() === '') {
    return -1;
  }
  if (gitTry(['-C', root, 'fetch', '--', remote, ref]).code !== 0) {
    return -2;
  }
  const theirs = g(root, ['rev-parse', 'FETCH_HEAD']);
  const ours = refSha(root, ref);
  if (ours === null) {
    g(root, ['update-ref', ref, theirs]);
  } else if (gitTry(['-C', root, 'merge-base', '--is-ancestor', ours, theirs]).code !== 0) {
    if (gitTry(['-C', root, 'merge-base', '--is-ancestor', theirs, ours]).code === 0) {
      // local ref is ahead — nothing new to materialize
    } else {
      mergeDataHeads(root, ref, ours, theirs);
    }
  } else {
    g(root, ['update-ref', ref, theirs]);
  }
  // a polluted ref must not clobber repo content: tracked files are
  // skipped outright — the ref only ever carries artifacts
  const tracked = new Set(g(root, ['ls-files', '-z']).split('\0').filter(Boolean));
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- root is the operator-selected checkout being canonicalized
  const realRoot = realpathSync(root);
  let written = 0;
  for (const [path] of treeEntries(root, ref)) {
    if (materializeEntry({ root, ref, realRoot, tracked }, path)) written += 1;
  }
  return written;
}
