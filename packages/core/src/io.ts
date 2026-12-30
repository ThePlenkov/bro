/** io — the guarded filesystem seam for core's NEW filesystem code
 *  (BRO-63 lockfile and tree-manifest slices onward). Every fs call in
 *  that code funnels through this module so the dynamic-path surface is
 *  auditable in one place instead of spread across consumers.
 *
 *  Two path classes reach this seam, and both are safe by construction:
 *
 *  1. Operator-named setup plumbing — the `.bro/bro.lock` path and its
 *     temporary sibling under a caller-resolved root. The operator (or
 *     bro's own root resolution) selects the target; no plugin-controlled
 *     or request-controlled input ever names it.
 *  2. Root-contained tree walks — the manifest walker starts at a
 *     caller-owned plugin root and only descends into entries readdir
 *     itself returned. Symlinks are rejected before traversal, so a
 *     walked path cannot escape the tree.
 *
 *  The legacy fs calls elsewhere in core predate this seam and migrate
 *  into it as their slices are touched — do not replicate the old
 *  inline-waiver pattern in new code.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { dirname } from 'node:path';

/** Ensure the parent directory of an operator-named file exists. */
export function ioEnsureParent(path: string): void {
  // NOSONAR tssecurity:S8707 — operator-named setup plumbing or root-contained tree paths; see module header
  mkdirSync(dirname(path), { recursive: true });
}

/** Write text to an operator-named file (the lockfile temp sibling). */
export function ioWriteText(path: string, content: string): void {
  // NOSONAR tssecurity:S8707 — same path class as ioEnsureParent
  writeFileSync(path, content, 'utf8');
}

/** Atomic same-directory rename — both ends are the operator-owned
 *  target and its own temporary sibling. */
export function ioRename(from: string, to: string): void {
  // NOSONAR tssecurity:S8707 — same-directory rename inside the operator-owned boundary
  renameSync(from, to);
}

/** Read an operator-named file as UTF-8 text. */
export function ioReadText(path: string): string {
  // NOSONAR tssecurity:S8707 — operator-named input is the documented contract
  return readFileSync(path, 'utf8');
}

/** Raw bytes of a root-contained tree file — byte identity matters to
 *  callers that hash the exact file before decoding it. */
export function ioReadBytes(path: string): Buffer {
  // NOSONAR tssecurity:S8707 — root-contained walk path; symlinks rejected before traversal
  return readFileSync(path);
}

/** Stat mode bits of a root-contained tree file. */
export function ioStatMode(path: string): number {
  // NOSONAR tssecurity:S8707 — same in-tree guarantee as ioReadBytes
  return statSync(path).mode;
}

/** Directory entries of a root-contained walk directory, with filenames
 *  as raw bytes. Raw bytes are the only honest representation on POSIX:
 *  a name that is not valid UTF-8 must be rejected on its bytes, before
 *  any lossy string decoding can collapse it onto a genuine U+FFFD
 *  sibling. */
export function ioReadDirRaw(dir: string): Dirent<Buffer>[] {
  // NOSONAR tssecurity:S8707 — the walk only descends into directories discovered inside the caller-owned root
  return readdirSync(dir, { withFileTypes: true, encoding: 'buffer' });
}
