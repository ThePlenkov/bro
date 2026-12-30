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
import { type Dirent, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

/** A manifest entry's path must be valid UTF-8 — Node strings can carry
 *  lone surrogates (raw byte filenames decode lossily), and a lone
 *  surrogate is not valid UTF-8. TextEncoder replaces them with U+FFFD
 *  on encode, so a lossless round-trip is exactly the well-formedness
 *  probe — the repo's ES2022 target predates
 *  String.prototype.isWellFormed (ES2024). Genuine U+FFFD chars encode
 *  and decode as themselves, so they pass, correctly. The delimiters are
 *  refused for a different reason: valid UTF-8, but they break the
 *  line-based serialization's injectivity. The check is a property of
 *  the entry, not of bare strings — the manifest is the domain. */
function checkEntryPath(entry: ManifestEntry): void {
  const rel = entry.path;
  if (new TextDecoder().decode(new TextEncoder().encode(rel)) !== rel) {
    throw new PluginTreeError({
      code: 'plugin.path_invalid',
      treePath: rel,
      detail: DETAILS.notUtf8,
    });
  }
  if (PATH_DELIMITERS.some(d => rel.includes(d))) {
    throw new PluginTreeError({
      code: 'plugin.path_invalid',
      treePath: rel,
      detail: DETAILS.delimiter,
    });
  }
}

function inspectFile(full: string): { sha256: string; mode: '644' | '755' } {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- `full` joins the caller-owned plugin root with segments readdir itself returned; symlinks are rejected before traversal, so the path cannot escape the tree
  const mode = statSync(full).mode & 0o111 ? ('755' as const) : ('644' as const);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- same in-tree guarantee as the stat above
  const sha256 = createHash('sha256').update(readFileSync(full)).digest('hex');
  return { sha256, mode };
}

interface Walk {
  root: string;
  /** path segments from root to the directory being visited. */
  segments: string[];
  entries: ManifestEntry[];
}

function visitEntry(walk: Walk, dirent: Dirent): void {
  const segments = [...walk.segments, dirent.name];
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
  const entry: ManifestEntry = { path: rel, ...inspectFile(full) };
  checkEntryPath(entry);
  walk.entries.push(entry);
}

function walkTree(walk: Walk): void {
  const dir = walk.segments.length === 0 ? walk.root : join(walk.root, ...walk.segments);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the walk starts at the caller-owned plugin root and only descends into directories discovered inside it
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    visitEntry(walk, dirent);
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
