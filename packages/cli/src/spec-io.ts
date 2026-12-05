/**
 * The spec-author stage's guarded filesystem seam (specs/BRO-21-ship.spec.md
 * slice S3) — the one place a generated spec reaches disk. A path that
 * is lexically inside the spec root can still leave it through a
 * symlinked directory or leaf, so the write is proven on the CANONICAL
 * tree: the nearest existing ancestor is checked before `mkdir` (a
 * symlinked parent must not receive new directories outside the
 * root), the parent again after, and a symlinked leaf is refused
 * (`writeFileSync` would follow it).
 *
 * The incept stage (slice S4) reads a spec back through the same seam:
 * the file's canonical path must stay under the canonical root.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';

export class ContainedWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainedWriteError';
  }
}

export class ContainedReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainedReadError';
  }
}

/** A write confined to `root`: `path` is absolute and already
 *  lexically inside `root` (the caller owns that check); `root` is
 *  operator-named and is created and canonicalized, not judged. */
export interface ContainedWrite {
  root: string;
  path: string;
  text: string;
}

/** `abs` is at or below `base` (both canonical). */
const within = (base: string, abs: string): boolean => {
  const rel = relative(base, abs);
  return !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

/** The nearest ancestor of `path` (itself included) that exists. */
function nearestExisting(path: string): string {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

/** Write `w.text` at `w.path`, refusing any symlink that would carry
 *  it outside `w.root` — fails loud, never writes elsewhere. */
export function writeContained(w: ContainedWrite): void {
  mkdirSync(w.root, { recursive: true });
  const realRoot = realpathSync(w.root);
  const parent = dirname(w.path);
  const refused = new ContainedWriteError(
    `${JSON.stringify(w.path)} leaves ${JSON.stringify(w.root)} through a symlink`
  );
  if (!within(realRoot, realpathSync(nearestExisting(parent)))) throw refused;
  mkdirSync(parent, { recursive: true });
  const leaf = lstatSync(w.path, { throwIfNoEntry: false });
  if (!within(realRoot, realpathSync(parent)) || leaf?.isSymbolicLink() === true) throw refused;
  writeFileSync(w.path, w.text);
}

/** A read confined to `root`: `path` is absolute and already lexically
 *  inside `root` (the caller owns that check). */
export interface ContainedRead {
  root: string;
  path: string;
}

/** Read `r.path` as UTF-8, refusing a file whose canonical path leaves
 *  `r.root` through a symlinked directory or leaf — fails loud. */
export function readContained(r: ContainedRead): string {
  const real = realpathSync(r.path);
  if (!within(realpathSync(r.root), real)) {
    throw new ContainedReadError(
      `${JSON.stringify(r.path)} leaves ${JSON.stringify(r.root)} through a symlink`
    );
  }
  return readFileSync(real, 'utf8');
}
