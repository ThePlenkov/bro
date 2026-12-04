/** The pipeline plane's fs seam — every dynamic-path filesystem call
 *  in the runner/waker funnels through this module so it can be
 *  audited in one place (CONTRIBUTING.md: static-analysis-shaped
 *  seams). The paths are bro-built, never customer input: the plane
 *  root is `<git-common>/bro/pipeline` — git's own common dir,
 *  operator-named through `opts.dir` — and every file name below it
 *  is a runner-minted run id (RUN_ID_RE) or its fixed-suffix
 *  derivative (`*.journal.jsonl`, `*.wake.json`, the pid-scoped
 *  atomic-write sibling). `inPlane` re-proves lexical containment
 *  before any file call, so a malformed run id or a `..` segment
 *  never reaches fs. The directory reads act on the root itself —
 *  operator-named, nothing dynamic to guard. */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

/** Lexical containment proof — the plane root is fixed and
 *  operator-named, so a target resolving outside it is a bug in the
 *  caller, never a path to touch. */
const inPlane = (root: string, target: string): string => {
  const rel = relative(resolve(root), resolve(target));
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`pipeline io: path escapes the plane — ${target}`);
  }
  return target;
};

/** Entries of the plane root itself — the root is operator-named. */
export const readPlaneDir = (root: string): string[] => readdirSync(root);

/** UTF-8 text of a file inside the plane. */
export const readPlaneFile = (root: string, file: string): string =>
  readFileSync(inPlane(root, file), 'utf8');

/** The plane root, recursively — a no-op when it already exists. */
export const ensurePlaneDir = (root: string): void => {
  mkdirSync(root, { recursive: true });
};

/** Write UTF-8 text to a file inside the plane. */
export const writePlaneFile = (root: string, file: string, data: string): void => {
  writeFileSync(inPlane(root, file), data);
};

/** Atomic-publish rename inside the plane — both ends proven. */
export const renamePlaneFile = (root: string, from: string, to: string): void => {
  renameSync(inPlane(root, from), inPlane(root, to));
};
