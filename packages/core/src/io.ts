/** io — the guarded filesystem seam for core's NEW filesystem code
 *  (BRO-63 lockfile and tree-manifest slices onward). Every fs call in
 *  that code funnels through this module so the dynamic-path surface is
 *  auditable in one place instead of spread across consumers.
 *
 *  Five path classes reach this seam, and all are safe by construction:
 *
 *  1. Operator-named setup plumbing — the `.bro/bro.lock` path and its
 *     temporary sibling under a caller-resolved root. The operator (or
 *     bro's own root resolution) selects the target; no plugin-controlled
 *     or request-controlled input ever names it.
 *  2. Root-contained tree walks — the manifest walker starts at a
 *     caller-owned plugin root and only descends into entries readdir
 *     itself returned. Symlinks are rejected before traversal, so a
 *     walked path cannot escape the tree.
 *  3. Manifest-relative runtime reads — the runtime verifier rejects
 *     absolute paths and dot segments before joining below the plugin
 *     root, then uses the non-following lstat view on every tree
 *     component so a symlink cannot redirect the read outside the tree.
 *  4. Root-contained config closures — the setup-config scanner starts at
 *     an operator-named config path, resolves only statically declared
 *     module specifiers, and realpath-checks restricted closures before
 *     reading. The scanner's caller owns the root boundary.
 *  5. Git-reported worktree entries below a caller-resolved repository
 *     root — repository-state hashing inspects entry type and reads a
 *     symlink's own target bytes without following the link.
 *  6. Operator-owned artifact cache and staging trees — archive entry
 *     paths are canonicalized and collision-checked before joining below
 *     a cache-local root, and the content-addressed canonical tree is
 *     replaced only after its extracted bytes verify against the pin.
 *
 *  The legacy fs calls elsewhere in core predate this seam and migrate
 *  into it as their slices are touched — do not replicate the old
 *  inline-waiver pattern in new code.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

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

/** Ensure one operator-owned cache or staging directory exists. Artifact
 *  extraction path elements are validated by the caller before they are
 *  joined below this root. */
export function ioEnsureDirectory(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** Create one operator-owned directory exactly once. Unlike recursive
 *  ensure, EEXIST remains an error so append-only run roots cannot be
 *  silently reused or rewritten by a second preparation. */
export function ioCreateExclusiveDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700 });
}

/** Ensure an operator-owned private state directory has exactly the requested
 *  private mode. Recursive creation applies the mode to newly created
 *  components; chmod then repairs a pre-existing broader directory because
 *  local state privacy is part of the data contract, not a best-effort hint. */
export function ioEnsurePrivateDirectory(path: string, mode: 0o700 | 0o755 = 0o700): void {
  mkdirSync(path, { recursive: true, mode });
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`private state path is not a real directory: ${path}`);
  }
  chmodSync(path, mode);
}

/** Create one operator-owned private binary file only when absent. Returns
 *  false when an existing file won the creation race; callers then read the
 *  winner so a machine-local secret is generated exactly once. */
export function ioWritePrivateBytesIfAbsent(path: string, content: Buffer): boolean {
  ioEnsureParent(path);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Repair the final private-state file's mode without following a symlink.
 *  Callers use this only after the same no-follow boundary established that
 *  the path is a regular file. */
export function ioEnsurePrivateFileMode(path: string, mode: 0o600 = 0o600): void {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    if (!fstatSync(fd).isFile()) throw new IoNotRegularFileError();
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

/** Write one artifact payload file inside the operator-owned extraction
 *  staging tree. The mode is normalized by the tar reader to the tree
 *  manifest's 644/755 alphabet before it reaches this seam. */
export function ioWriteArtifactBytes(path: string, content: Buffer, mode: 0o644 | 0o755): void {
  ioEnsureParent(path);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags, mode);
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** Write one operator-owned bytes file only when absent. Returns false when
 *  an existing file won the creation race. Append-only run ledgers use this
 *  seam so a second writer can never rewrite the first row. */
export function ioWriteBytesIfAbsent(path: string, content: Buffer, mode: 0o644 | 0o755): boolean {
  ioEnsureParent(path);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    try {
      unlinkSync(path);
    } catch {
      // Best-effort cleanup of the file this exclusive create just made;
      // cleanup failure must not mask the original write failure.
    }
    throw err;
  }
  return true;
}

/** Remove one operator-owned artifact staging tree or one canonical cache
 *  tree already proven not to match its content address. A verified staging
 *  tree is renamed into place only after this removal, so deletion is never
 *  used as an unauthenticated cache mutation path. */
export function ioRemoveArtifactTree(path: string): void {
  rmSync(path, { recursive: true, force: true });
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

/** Append text to an operator-owned private file without following a final
 *  symlink. A newly created file is mode 0600; an existing file keeps its
 *  mode, with replacement writers responsible for reasserting privacy. */
export interface IoPrivateTextAppend {
  path: string;
  content: string;
}

export function ioAppendPrivateText(input: IoPrivateTextAppend): void {
  ioEnsureParent(input.path);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(input.path, flags, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, input.content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

export interface IoPrivateTextWrite {
  path: string;
  content: string;
}

/** Remove one operator-owned backend-storage file. Callers validate the path
 *  class before invoking this seam; cleanup of atomic-write temporaries uses
 *  the same primitive. */
export function ioRemoveFile(path: string): void {
  // NOSONAR tssecurity:S8707 — operator-owned backend storage or atomic temp path validated by caller seam
  unlinkSync(path);
}

/** Atomically replace an operator-owned private state file. The temporary
 *  file is created with mode 0600 and the mode is reasserted on the open
 *  descriptor before content is written, so replacement never widens the
 *  permissions of an existing state file. */
export function ioWritePrivateTextAtomic(input: IoPrivateTextWrite): void {
  const { path, content } = input;
  ioEnsureParent(path);
  const temporary = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_TRUNC |
    (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(temporary, flags, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content, 'utf8');
    } finally {
      closeSync(fd);
    }
    ioRename(temporary, path);
  } catch (err) {
    try {
      ioRemoveFile(temporary);
    } catch {
      // Best-effort cleanup: a cleanup failure must not mask the write or
      // rename failure already propagating to the caller.
    }
    throw err;
  }
}

export class IoNotRegularFileError extends Error {
  constructor() {
    super('not a regular file');
    this.name = 'IoNotRegularFileError';
  }
}

/** Read the tail of an operator-owned regular file without following a final
 *  symlink. The returned byte window is exact and carries its absolute file
 *  offset so callers can distinguish a complete small file from a truncated
 *  tail probe. */
export function ioReadRegularFileTail(
  path: string,
  maxBytes: number
): { bytes: Buffer; mode: number; size: number; position: number } {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('tail read bound must be a positive integer number of bytes');
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new IoNotRegularFileError();
    const length = Math.min(stat.size, maxBytes);
    const position = stat.size - length;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, position + offset);
      if (read === 0) break;
      offset += read;
    }
    return { bytes: buffer.subarray(0, offset), mode: stat.mode, size: stat.size, position };
  } finally {
    closeSync(fd);
  }
}

export class IoFileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`regular file exceeds ${maxBytes} bytes`);
    this.name = 'IoFileTooLargeError';
  }
}

function validateRegularFileReadBound(maxBytes: number | undefined): void {
  if (maxBytes === undefined) return;
  if (!Number.isInteger(maxBytes)) {
    throw new TypeError('regular-file byte bound must be a positive integer');
  }
  if (maxBytes <= 0) throw new TypeError('regular-file byte bound must be a positive integer');
}

function readBoundedRegularFile(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset <= maxBytes) {
    const remaining = maxBytes + 1 - offset;
    const chunk = Buffer.alloc(Math.min(64 * 1024, remaining));
    const read = readSync(fd, chunk, 0, chunk.length, offset);
    if (read === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, read)));
    offset += read;
    if (offset > maxBytes) throw new IoFileTooLargeError(maxBytes);
  }
  return Buffer.concat(chunks, offset);
}

function readOpenedRegularFile(
  fd: number,
  stat: ReturnType<typeof fstatSync>,
  maxBytes: number | undefined
): Buffer {
  if (!stat.isFile()) throw new IoNotRegularFileError();
  if (maxBytes === undefined) return readFileSync(fd);
  if (stat.size > maxBytes) throw new IoFileTooLargeError(maxBytes);
  return readBoundedRegularFile(fd, maxBytes);
}

/** Bytes and mode bits of one opened regular file. Opening once — with
 *  final-symlink following disabled and nonblocking semantics — then
 *  fstatting that descriptor keeps the type/mode check tied to the bytes
 *  being hashed. A replacement final symlink is refused by the open, and
 *  a replacement FIFO cannot block the invocation while its type is
 *  inspected. When `maxBytes` is supplied, at most one byte past the bound
 *  is read before `IoFileTooLargeError` fails the boundary. */
export function ioReadRegularFileBytes(
  path: string,
  options: { maxBytes?: number } = {}
): { bytes: Buffer; mode: number } {
  validateRegularFileReadBound(options.maxBytes);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  // NOSONAR tssecurity:S8707 — root-contained walk path; symlinks rejected before traversal
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    return { bytes: readOpenedRegularFile(fd, stat, options.maxBytes), mode: stat.mode };
  } finally {
    closeSync(fd);
  }
}

export interface IoLstatKind {
  mode: number;
  /** Logical byte size in the non-following directory entry view. */
  size: number;
  regularFile: boolean;
  directory: boolean;
  symbolicLink: boolean;
  /** Present only when requested and the entry is a symlink. */
  symlinkTargetBytes?: Buffer;
}

export interface IoLstatOptions {
  includeSymlinkTarget?: boolean;
}

/** Type and mode bits of a root-contained tree file without following a
 *  final symlink. Runtime hash-on-read needs the non-following view: the
 *  tree contract forbids symlinks, so following one would silently hash
 *  content outside the manifest boundary. Repository-state hashing can ask
 *  for the link's own target bytes in the same non-following view. */
export function ioLstatKind(path: string, options: IoLstatOptions = {}): IoLstatKind {
  // NOSONAR tssecurity:S8707 — same in-tree guarantee as ioReadBytes
  const stat = lstatSync(path);
  const kind: IoLstatKind = {
    mode: stat.mode,
    size: stat.size,
    regularFile: stat.isFile(),
    directory: stat.isDirectory(),
    symbolicLink: stat.isSymbolicLink(),
  };
  if (kind.symbolicLink && options.includeSymlinkTarget === true) {
    kind.symlinkTargetBytes = readlinkSync(path, { encoding: 'buffer' });
  }
  return kind;
}

export type IoPathKind = 'file' | 'directory' | 'other';

/** Classify a scanner-resolved path, following a symlink to the target it
 *  names. Absence is null; permission and I/O errors remain loud. */
export function ioPathKind(path: string): IoPathKind | null {
  try {
    const stat = statSync(path);
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
    return 'other';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/** Canonical target of a scanner-resolved path. The caller compares this
 *  with its ownership boundary before any content is trusted. */
export function ioRealpath(path: string): string {
  // NOSONAR tssecurity:S8707 — root-contained scanner path; boundary checked by the config resolver
  return realpathSync(path);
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

function readRawDirEntry(handle: ReturnType<typeof opendirSync>): Dirent<Buffer> | null {
  const entry = handle.readSync();
  if (entry === null) return null;
  if (!Buffer.isBuffer(entry.name)) {
    throw new Error('buffer directory encoding must yield raw entry names');
  }
  return entry as unknown as Dirent<Buffer>;
}

/** Read at most `maxEntries` raw directory entries while probing exactly one
 *  entry past that budget. Audits use this when a hostile tree can contain
 *  unbounded fanout: an over-budget directory fails closed without first
 *  materializing every filename in memory. */
export function ioReadDirRawBounded(
  dir: string,
  maxEntries: number
): { entries: Dirent<Buffer>[]; overflowed: boolean } {
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new Error(`directory read bound must be a non-negative integer: ${maxEntries}`);
  }
  // Node supports `buffer` here and returns Buffer-backed dirents, but the
  // current @types/node OpenDirOptions union omits that supported encoding.
  const options = { encoding: 'buffer' } as unknown as Parameters<typeof opendirSync>[1];
  const handle = opendirSync(dir, options);
  const entries: Dirent<Buffer>[] = [];
  let entry: Dirent<Buffer> | null = null;
  try {
    entry = readRawDirEntry(handle);
    while ([entry !== null, entries.length < maxEntries].every(Boolean)) {
      if (entry !== null) entries.push(entry);
      entry = readRawDirEntry(handle);
    }
  } finally {
    handle.closeSync();
  }
  return { entries, overflowed: entry !== null };
}

const COPY_UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function copyTreeEntryName(bytes: Buffer): string {
  return COPY_UTF8_FATAL.decode(bytes);
}

const COPY_FILE_CHUNK_BYTES = 1024 * 1024;

function copyRegularFileBounded(input: {
  source: string;
  target: string;
  mode: number;
  state: IoCopyTreeState;
}): void {
  ioEnsureParent(input.target);
  const sourceFlags =
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const sourceFd = openSync(input.source, sourceFlags);
  let targetFd: number | undefined;
  try {
    const stat = fstatSync(sourceFd);
    if (!stat.isFile()) throw new Error(`tree copy source is not a regular file: ${input.source}`);
    copyTreeBudget(input.state, stat.size);
    const targetFlags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    targetFd = openSync(input.target, targetFlags, input.mode & 0o777);
    fchmodSync(targetFd, input.mode & 0o777);
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(COPY_FILE_CHUNK_BYTES, stat.size)));
    let copied = 0;
    while (copied < stat.size) {
      const count = readSync(sourceFd, chunk, 0, Math.min(chunk.length, stat.size - copied), null);
      if (count === 0) throw new Error(`tree copy source changed while reading: ${input.source}`);
      writeFileSync(targetFd, chunk.subarray(0, count));
      copied += count;
    }
  } finally {
    if (targetFd !== undefined) closeSync(targetFd);
    closeSync(sourceFd);
  }
}

interface IoCopyTreeState {
  sourceRoot: string;
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
}

function copyTreeBudget(state: IoCopyTreeState, bytes: number): void {
  state.entries += 1;
  state.bytes += bytes;
  if (state.entries > state.maxEntries) {
    throw new Error(`tree copy exceeds the ${state.maxEntries} entry bound`);
  }
  if (state.bytes > state.maxBytes) {
    throw new Error(`tree copy exceeds the ${state.maxBytes} byte bound`);
  }
}

function copySymlinkTargetContained(input: {
  sourceRoot: string;
  source: string;
  target: string;
}): boolean {
  if (isAbsolute(input.target)) return false;
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(input.target)) return false;
  // Resolve the relative target lexically from the link's root-relative
  // directory. Upward components are safe when their normalized result still
  // lands inside the copied root; because every copied link is held to this
  // same invariant, chained links cannot inductively escape either.
  const linkDirectory = relative(input.sourceRoot, dirname(input.source));
  const resolved = normalize(join(linkDirectory, input.target));
  return !/^(?:\.\.)(?:[\\/]|$)/.test(resolved);
}

function copyTreeSymlink(input: {
  source: string;
  target: string;
  targetBytes: Buffer | undefined;
  state: IoCopyTreeState;
}): void {
  if (input.targetBytes === undefined) {
    throw new Error(`symlink target is unreadable: ${input.source}`);
  }
  const targetText = copyTreeEntryName(input.targetBytes);
  if (
    !copySymlinkTargetContained({
      sourceRoot: input.state.sourceRoot,
      source: input.source,
      target: targetText,
    })
  ) {
    throw new Error(`tree copy symlink target is not safely relocation-contained: ${input.source}`);
  }
  copyTreeBudget(input.state, 0);
  symlinkSync(targetText, input.target);
}

function copyTreeEntry(input: {
  source: string;
  target: string;
  name: string;
  state: IoCopyTreeState;
}): void {
  const source = join(input.source, input.name);
  const target = join(input.target, input.name);
  const kind = ioLstatKind(source, { includeSymlinkTarget: true });
  if (kind.symbolicLink) {
    copyTreeSymlink({
      source,
      target,
      targetBytes: kind.symlinkTargetBytes,
      state: input.state,
    });
    return;
  }
  if (kind.directory) {
    copyTreeBudget(input.state, 0);
    // Read-only source directories still have to receive children in the
    // copy. Create writable, then restore the original mode afterwards.
    mkdirSync(target, { mode: (kind.mode | 0o700) & 0o777 });
    try {
      copyTreeEntries({ source, target, state: input.state });
    } finally {
      chmodSync(target, kind.mode & 0o777);
    }
    return;
  }
  if (!kind.regularFile) throw new Error(`tree copy cannot copy non-file entry: ${source}`);
  copyRegularFileBounded({ source, target, mode: kind.mode, state: input.state });
}

function copyTreeEntries(input: { source: string; target: string; state: IoCopyTreeState }): void {
  // Materializing a directory can itself exceed the entry budget. Ask the
  // bounded reader for only the entries that could still fit; one more
  // source entry overflows before the whole directory is held in memory.
  const remaining = input.state.maxEntries - input.state.entries;
  const materialized = ioReadDirRawBounded(input.source, remaining);
  if (materialized.overflowed) {
    throw new Error(`tree copy exceeds the ${input.state.maxEntries} entry bound`);
  }
  const rows = materialized.entries.sort((left, right) => Buffer.compare(left.name, right.name));
  for (const row of rows) {
    copyTreeEntry({
      source: input.source,
      target: input.target,
      name: copyTreeEntryName(row.name),
      state: input.state,
    });
  }
}

/** Copy one root-contained tree without following symlinks. Contained
 *  relative links are recreated as links rather than resolved; absolute or
 *  root-escaping links are refused because they would make the "separate"
 *  verification copy depend on files outside that copy. Non-regular
 *  devices/FIFOs are refused, and explicit entry/byte bounds make verifier
 *  workspace copies a bounded infrastructure operation instead of an
 *  uncontrolled recursive duplicate. The target is created exclusively;
 *  partial copies are left for the caller's contained error evidence path,
 *  never silently reused. */
function assertCopyTreeBounds(input: { maxEntries: number; maxBytes: number }): void {
  if (!Number.isInteger(input.maxEntries) || input.maxEntries <= 0) {
    throw new TypeError('tree copy entry bound must be a positive integer');
  }
  if (!Number.isInteger(input.maxBytes) || input.maxBytes <= 0) {
    throw new TypeError('tree copy byte bound must be a positive integer');
  }
}

function assertCopyTreeSource(sourceDir: string): void {
  const sourceKind = ioLstatKind(sourceDir);
  if (!sourceKind.directory || sourceKind.symbolicLink) {
    throw new Error('tree copy source must be a real directory');
  }
}

function copyTreeAncestorProblem(cursor: string): string | null {
  const kind = ioLstatKind(cursor);
  if (kind.symbolicLink) return `tree copy target ancestor is a symlink: ${cursor}`;
  if (!kind.directory) return `tree copy target ancestor is not a directory: ${cursor}`;
  return null;
}

function copyTreeLineageEnd(input: {
  cursor: string;
  parent: string;
  trustedAncestor?: string;
}): boolean {
  return input.cursor === input.trustedAncestor || input.parent === input.cursor;
}

function assertCopyTreeTargetLineage(input: {
  targetDir: string;
  trustedAncestorDir?: string;
}): void {
  // The target itself is created exclusively below, but an attacker-created
  // symlink in an existing ancestor would redirect that creation outside
  // the run root. Existing lineage is inspected without following links;
  // this is a fail-closed best-effort guard against pre-created ancestry,
  // not a claim that POSIX rename races are impossible.
  const trustedAncestor =
    input.trustedAncestorDir === undefined ? undefined : resolve(input.trustedAncestorDir);
  let cursor = dirname(resolve(input.targetDir));
  for (;;) {
    const problem = copyTreeAncestorProblem(cursor);
    if (problem !== null) throw new Error(problem);
    const parent = dirname(cursor);
    if (copyTreeLineageEnd({ cursor, parent, trustedAncestor })) return;
    cursor = parent;
  }
}

export function ioCopyTree(input: {
  sourceDir: string;
  targetDir: string;
  maxEntries: number;
  maxBytes: number;
  /** Operator-trusted real directory at which target ancestry validation
   *  stops. Components at or below it are still validated; trusted aliases
   *  above it (for example a symlinked /tmp or experiments root) remain the
   *  caller's boundary rather than spuriously failing the copy. */
  trustedAncestorDir?: string;
}): { entries: number; bytes: number } {
  assertCopyTreeBounds(input);
  assertCopyTreeSource(input.sourceDir);
  assertCopyTreeTargetLineage({
    targetDir: input.targetDir,
    ...(input.trustedAncestorDir === undefined
      ? {}
      : { trustedAncestorDir: input.trustedAncestorDir }),
  });
  ioCreateExclusiveDirectory(input.targetDir);
  const state: IoCopyTreeState = {
    sourceRoot: input.sourceDir,
    entries: 1,
    bytes: 0,
    maxEntries: input.maxEntries,
    maxBytes: input.maxBytes,
  };
  copyTreeEntries({ source: input.sourceDir, target: input.targetDir, state });
  return { entries: state.entries, bytes: state.bytes };
}
