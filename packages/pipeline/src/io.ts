/** The pipeline plane's fs seam — every dynamic-path filesystem call
 *  in the runner/waker funnels through this module so it can be
 *  audited in one place (CONTRIBUTING.md: static-analysis-shaped
 *  seams). The paths are bro-built, never customer input: the plane
 *  root is `<git-common>/bro/pipeline` — git's own common dir,
 *  operator-named through `opts.dir` — and every file name below it
 *  is a runner-minted run id (RUN_ID_RE) or its fixed-suffix
 *  derivative (`*.journal.jsonl`, `*.wake.json`, the pid-scoped
 *  atomic-write sibling). The seam is a Plane OBJECT, not a bag of
 *  path strings: construction binds the operator-named root once and
 *  every method proves lexical AND realpath containment before fs, so
 *  a malformed run id, a `..` segment, or a symlink inside the plane
 *  never redirects fs outside it. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

interface PlaneTarget {
  root: string;
  target: string;
}

interface PlaneProbe extends PlaneTarget {
  probe: string;
}

interface PlaneFile {
  file: string;
}

interface PlaneWrite extends PlaneFile {
  data: string;
}

interface PlaneRename {
  from: string;
  to: string;
}

interface OpenSpec {
  file: string;
  flags: number;
}

interface OpenedFile {
  fd: number;
  file: string;
}

interface FdUse<T> {
  fd: number;
  use: () => T;
}

/** The guarded view of one pipeline plane. Construction binds the
 *  root; every file method re-proves containment on each call (a
 *  symlink appearing after construction is still caught). */
export interface PipelinePlane {
  readDir(): string[];
  ensureDir(): void;
  readFile(file: PlaneFile): string;
  writeFile(write: PlaneWrite): void;
  rename(rename: PlaneRename): void;
}

/** A relative path escapes only when `..` is a path SEGMENT — a
 *  run id may itself begin with dots (`..r1` is RUN_ID_RE-valid), and
 *  that in-plane name must not be mistaken for traversal. */
const escapes = (rel: string): boolean => /^\.\.(?:[/\\]|$)/.test(rel) || isAbsolute(rel);

/** lstat presence — unlike existsSync this sees a dangling symlink as
 *  an existing path component. ENOENT/ENOTDIR mean absent; every other
 *  failure is loud because a containment proof that cannot inspect the
 *  path must not degrade to a pass. */
const present = (path: string): boolean => {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw e;
  }
};

const realRoot = (paths: PlaneTarget): string =>
  present(paths.root) ? realpathSync(paths.root) : paths.root;

/** The deepest path component that exists, walking no farther than
 *  the root. lstat (not existsSync) makes a dangling symlink visible —
 *  it is still a filesystem object whose realpath cannot be proven. */
const deepestExisting = (probe: PlaneProbe): string => {
  if (present(probe.probe) || probe.probe === probe.root) {
    return probe.probe;
  }
  const up = dirname(probe.probe);
  return up === probe.probe ? probe.probe : deepestExisting({ ...probe, probe: up });
};

const assertLexicalContainment = (paths: PlaneTarget): void => {
  if (escapes(relative(paths.root, paths.target))) {
    throw new Error(`pipeline io: path escapes the plane — ${paths.target}`);
  }
};

/** Real containment proof — the deepest existing prefix against the
 *  real root. The prefix walk catches a symlinked directory inside the
 *  plane even when the leaf does not exist yet; a missing root has no
 *  in-plane symlink to escape through, so the lexical proof is enough. */
const assertRealContainment = (paths: PlaneTarget): void => {
  const probe = deepestExisting({ ...paths, probe: paths.target });
  if (!present(probe)) {
    return;
  }
  if (escapes(relative(realRoot(paths), realpathSync(probe)))) {
    throw new Error(`pipeline io: path escapes the plane — ${paths.target}`);
  }
};

/** Containment proof — lexical first, then realpath. Returns the
 *  canonical target spelling the fs operation may use. */
const inPlane = (paths: PlaneTarget): string => {
  assertLexicalContainment(paths);
  assertRealContainment(paths);
  return paths.target;
};

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** Opening a FIFO read-only blocks until a writer appears, so a
 *  planted FIFO at a plane path would hang the caller before fstat
 *  could reject it. O_NONBLOCK makes the open return immediately —
 *  for a FIFO the fd is then rejected by the regular-file check;
 *  for a regular file the flag has no blocking semantics to lose. */
const NON_BLOCKING = constants.O_NONBLOCK ?? 0;

const assertRegularFile = (opened: OpenedFile): void => {
  if (!fstatSync(opened.fd).isFile()) {
    throw new Error(`pipeline io: target is not a regular file — ${opened.file}`);
  }
};

/** Open a regular file without following a final-component symlink.
 *  Node has no openat(2), so ancestor swaps remain a race the realpath
 *  proof can only mitigate; the descriptor keeps the data operation on
 *  the object that was opened and fstat rejects non-regular targets on
 *  platforms without O_NOFOLLOW. */
const openPlaneFile = (spec: OpenSpec): number => {
  const fd = openSync(spec.file, spec.flags | NO_FOLLOW | NON_BLOCKING);
  try {
    assertRegularFile({ fd, file: spec.file });
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
};

const withFd = <T>(op: FdUse<T>): T => {
  try {
    return op.use();
  } finally {
    closeSync(op.fd);
  }
};

/** Bind one operator-named pipeline plane root. All methods are small
 *  veneers over the two proofs above — this object is the structural
 *  seam scanners and reviewers audit, not a collection of raw paths. */
export const planeIO = (root: string): PipelinePlane => {
  const planeRoot = resolve(root);
  const target = (input: PlaneFile): string =>
    inPlane({ root: planeRoot, target: resolve(input.file) });
  return {
    readDir: () => readdirSync(planeRoot),
    ensureDir: () => {
      mkdirSync(planeRoot, { recursive: true });
    },
    readFile: input => {
      const fd = openPlaneFile({ file: target(input), flags: constants.O_RDONLY });
      return withFd({ fd, use: () => readFileSync(fd, 'utf8') });
    },
    writeFile: ({ file, data }) => {
      const fd = openPlaneFile({
        file: target({ file }),
        flags: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      });
      withFd({
        fd,
        use: () => {
          writeFileSync(fd, data);
        },
      });
    },
    rename: ({ from, to }) => {
      renameSync(target({ file: from }), target({ file: to }));
    },
  };
};
