/**
 * tree-manifest — file-tree manifest hashing per BRO-63 §File-tree
 * manifest hashing.
 *
 * The manifest covers every regular file under a plugin root,
 * recursively; symlinks are forbidden outright (`plugin.symlink`) and
 * paths containing `\n`, `\r`, or NUL — or not valid UTF-8 — are refused
 * (`plugin.path_invalid`), because the line-based serialization is only
 * injective over a path alphabet that excludes its delimiters.
 *
 * The serialization is canonical and deliberately not JSON: one line per
 * entry, `<sha256-hex> <mode> <path>\n`, entries sorted by byte order of
 * the path, and `treeHash` is the SHA-256 hex of the concatenation.
 * Two independent implementations hashing the same tree must produce the
 * same digest — the function here is pure and deterministic: no clocks,
 * no environment, no iteration-order dependence.
 */
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { join } from 'node:path';
import { ioReadDirRaw, ioReadRegularFileBytes } from './io.ts';

export interface ManifestEntry {
  /** relative POSIX-style path — `/` separators, no leading `./`. */
  path: string;
  /** sha256 hex over the raw file bytes. */
  sha256: string;
  /** `755` when any execute bit is set, else `644`. */
  mode: '644' | '755';
}

export interface TreeManifest {
  entries: ManifestEntry[];
  /** sha256 hex of the concatenated manifest lines in sorted order. */
  treeHash: string;
}

export type PluginTreeErrorCode = 'plugin.symlink' | 'plugin.path_invalid';

/** A tree that cannot be manifested fails setup — there is no partial
 *  manifest, because a partial hash would vouch for content it never
 *  covered. The fault is one object — code, path, and detail travel
 *  together because the code alone never carries enough provenance. */
export interface PluginTreeFault {
  code: PluginTreeErrorCode;
  /** the offending relative path — provenance is part of the contract. */
  treePath: string;
  detail: string;
}

export class PluginTreeError extends Error {
  readonly code: PluginTreeErrorCode;
  readonly treePath: string;
  constructor(fault: PluginTreeFault) {
    super(`${fault.code}: ${fault.detail} (${fault.treePath})`);
    this.code = fault.code;
    this.treePath = fault.treePath;
  }
}

/** Byte order of the UTF-8 encoding — NOT UTF-16 code units. For ASCII
 *  the two agree; for non-ASCII paths they do not, and the spec sorts by
 *  byte order so independent implementations agree regardless of
 *  language runtime. */
export function comparePathBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Detail texts as data — each defect kind's prose lives once, here. */
const DETAILS = {
  symlink: 'symlinks are forbidden in plugin trees',
  notUtf8: 'path is not valid UTF-8',
  delimiter: 'path contains a delimiter byte that breaks the line format',
  notRegularFile: 'not a regular file',
} as const;

/** The line format's delimiters — a path containing one is valid UTF-8
 *  but breaks the serialization's injectivity (one file could serialize
 *  as two lines and collide with a two-file tree). */
const PATH_DELIMITERS = ['\n', '\r', '\0'];

type ManifestPathTextDefect = 'notUtf8' | 'delimiter';

/** Node strings can carry lone surrogates, which are not valid UTF-8.
 *  TextEncoder replaces them with U+FFFD on encode, so a lossless
 *  round-trip is exactly the well-formedness probe — the repo's ES2022
 *  target predates String.prototype.isWellFormed (ES2024). Genuine
 *  U+FFFD chars encode and decode as themselves, so they pass, correctly.
 *  Delimiters are valid UTF-8 but break the line format's injectivity. */
function manifestPathTextDefect(value: string): ManifestPathTextDefect | null {
  const roundTrip = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    new TextEncoder().encode(value)
  );
  if (roundTrip !== value) return 'notUtf8';
  if (PATH_DELIMITERS.some(d => value.includes(d))) return 'delimiter';
  return null;
}

/** A manifest path is POSIX-style, relative, and contained by construction:
 *  no absolute prefix, empty segment, dot segment, or parent traversal. */
export function isManifestRelativePath(path: string): boolean {
  const textual = [path !== '', !path.startsWith('/'), manifestPathTextDefect(path) === null];
  const segments = path
    .split('/')
    .map(segment => segment !== '' && segment !== '.' && segment !== '..');
  return [...textual, ...segments].every(pass => pass);
}

/** A manifest entry's path must be valid UTF-8 and must not contain a
 *  line-format delimiter. The check is a property of the entry, not of
 *  bare strings — the manifest is the domain. */
function checkEntryPath(entry: ManifestEntry): void {
  const rel = entry.path;
  const defect = manifestPathTextDefect(rel);
  if (defect !== null) {
    throw new PluginTreeError({
      code: 'plugin.path_invalid',
      treePath: rel,
      detail: defect === 'notUtf8' ? DETAILS.notUtf8 : DETAILS.delimiter,
    });
  }
}

function inspectFile(full: string): { sha256: string; mode: '644' | '755' } {
  const opened = ioReadRegularFileBytes(full);
  const mode = opened.mode & 0o111 ? ('755' as const) : ('644' as const);
  const sha256 = createHash('sha256').update(opened.bytes).digest('hex');
  return { sha256, mode };
}

/** The type predicates are all the walker needs of a directory entry —
 *  the name arrives separately, already validated and decoded. */
type DirentKind = Pick<Dirent<Buffer>, 'isSymbolicLink' | 'isDirectory' | 'isFile'>;

/** One shared decoder — `decode` without `stream` resets state per
 *  call, so reuse is safe. Fatal mode is the whole point: a name whose
 *  bytes are not valid UTF-8 must throw HERE, on the bytes, because
 *  lossy decoding would collapse it onto U+FFFD — and onto any genuine
 *  U+FFFD sibling, whose file would then be read twice while the
 *  invalid file is never hashed. The fault's path is unrepresentable
 *  as a string, so provenance carries the raw bytes hex instead. */
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeEntryName(walk: Walk, bytes: Buffer): string {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    const rel = [...walk.segments, `invalid-utf8:${bytes.toString('hex')}`].join('/');
    throw new PluginTreeError({
      code: 'plugin.path_invalid',
      treePath: rel,
      detail: DETAILS.notUtf8,
    });
  }
}

interface Walk {
  root: string;
  /** path segments from root to the directory being visited. */
  segments: string[];
  entries: ManifestEntry[];
}

/** One directory entry, normalized: the name is validated and decoded,
 *  the kind predicates come straight from the raw dirent. */
interface WalkEntry {
  kind: DirentKind;
  name: string;
}

function visitEntry(walk: Walk, entry: WalkEntry): void {
  const dirent = entry.kind;
  const segments = [...walk.segments, entry.name];
  const rel = segments.join('/');
  if (dirent.isSymbolicLink()) {
    throw new PluginTreeError({ code: 'plugin.symlink', treePath: rel, detail: DETAILS.symlink });
  }
  if (dirent.isDirectory()) {
    walkTree({ ...walk, segments });
    return;
  }
  if (!dirent.isFile()) {
    // fifo/socket/device nodes cannot be represented as hashed content —
    // the tree is not a plugin tree, and a skipped entry would be a
    // silent gap in the integrity coverage.
    throw new PluginTreeError({
      code: 'plugin.path_invalid',
      treePath: rel,
      detail: DETAILS.notRegularFile,
    });
  }
  const full = join(walk.root, ...segments);
  const hashed: ManifestEntry = { path: rel, ...inspectFile(full) };
  checkEntryPath(hashed);
  walk.entries.push(hashed);
}

function walkTree(walk: Walk): void {
  const dir = walk.segments.length === 0 ? walk.root : join(walk.root, ...walk.segments);
  for (const dirent of ioReadDirRaw(dir)) {
    visitEntry(walk, { kind: dirent, name: decodeEntryName(walk, dirent.name) });
  }
}

/** One canonical manifest line — `<sha256-hex> <mode> <path>\n`. */
export function manifestLine(entry: ManifestEntry): string {
  return `${entry.sha256} ${entry.mode} ${entry.path}\n`;
}

/** The canonical serialization: entries sorted by byte order of the
 *  path, one line each, concatenated. No JSON, no whitespace freedom. */
export function serializeManifest(entries: ManifestEntry[]): string {
  const sorted = [...entries].sort((a, b) => comparePathBytes(a.path, b.path));
  return sorted.map(e => manifestLine(e)).join('');
}

/** treeHash is the SHA-256 hex digest of the canonical serialization. */
export function treeHashOf(entries: ManifestEntry[]): string {
  return createHash('sha256').update(serializeManifest(entries), 'utf8').digest('hex');
}

/** Hash the whole tree under `root` — pure and deterministic: the same
 *  tree produces byte-identical manifest lines and the same treeHash on
 *  every run. Throws PluginTreeError on symlinks, invalid paths, or
 *  non-regular entries; an unreadable directory surfaces as the fs
 *  error itself, which is equally fatal to setup. */
export function hashPluginTree(root: string): TreeManifest {
  const walk: Walk = { root, segments: [], entries: [] };
  walkTree(walk);
  const sorted = [...walk.entries].sort((a, b) => comparePathBytes(a.path, b.path));
  return { entries: sorted, treeHash: treeHashOf(sorted) };
}
