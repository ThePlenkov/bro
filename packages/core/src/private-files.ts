/** Owner-only file/dir writes for bro-managed artifacts (spec
 *  bro-l8c4f.4). Prompt files, agent logs, env files, task bodies can
 *  carry secrets — umask-default modes left every one of them
 *  world-readable on a umask-022 host. The contract: create with
 *  PRIVATE_FILE_MODE, and repair a pre-existing permissive mode BEFORE
 *  the write/append lands (fchmod on the open fd), so new content never
 *  sits in a 0644 file.
 *
 *  Two hostile shapes in a dir another local user can write are refused
 *  outright rather than warned through: a symlinked artifact path
 *  (O_NOFOLLOW — the open fails ELOOP) and a foreign-owned regular file
 *  (fstat uid check — appending would feed an attacker's file).
 *
 *  Windows: fchmod maps onto the read-only attribute — these calls are
 *  effectively no-ops there. The owner-only equivalent is the NTFS ACL
 *  on the user profile / checkout, which is already the default; no
 *  code path branches on platform. A repair failure warns and the write
 *  proceeds — a filesystem without POSIX modes (FAT, some fuse mounts)
 *  must not break spawns. */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;

/** The instrumented seam — the pin-before-write ordering and the
 *  foreign-owner refusal are asserted by patching these slots, and a
 *  named import's binding snapshots at link time: a patched
 *  `fs.writeFileSync` never reaches a caller that imported it by name.
 *  Internal — not part of the package's API surface. */
export const privateFs = {
  fchmod: fchmodSync,
  fstat: fstatSync,
  truncate: ftruncateSync,
  write: writeFileSync,
};

/** O_NOFOLLOW where the platform has it — an artifact path swapped for
 *  a symlink must fail the open, never be followed to a target another
 *  local user reads. Absent on win32, where the profile ACL is the
 *  guard and the constant is undefined. */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export type PrivateFileData = string | Uint8Array;

export interface PrivatePath {
  path: string;
}

export interface PrivateFileWrite extends PrivatePath {
  data: PrivateFileData;
  /** O_EXCL — refuse ANY pre-existing name (a planted symlink or file
   *  in an attacker-writable dir) instead of following or truncating
   *  it. For tmp+rename writers, whose tmp path must never be inherited. */
  exclusive?: boolean;
}

interface PrivateOpen extends PrivatePath {
  flags: number;
}

interface PrivateDescriptor extends PrivatePath {
  fd: number;
}

interface PrivateWarning extends PrivatePath {
  err: unknown;
}

function warn({ path, err }: PrivateWarning): void {
  console.error(
    `warning: could not pin owner-only mode on ${path} — ${err instanceof Error ? err.message : String(err)}`
  );
}

/** Repair-before-write — open(2) create-mode covers a NEW file only;
 *  this pins the mode on an inherited permissive file before any byte
 *  lands. Best-effort: warn, never fail (non-POSIX filesystems). */
function pinPrivateFile({ fd, path }: PrivateDescriptor): void {
  try {
    privateFs.fchmod(fd, PRIVATE_FILE_MODE);
  } catch (err) {
    warn({ path, err });
  }
}

/** A file another user owns inside a bro artifact dir is planted —
 *  writing would feed their file (fchmod then fails EPERM and the
 *  warning path would append anyway). Refuse, don't warn through.
 *  POSIX-only: win32 has no uid in stat; the ACL owns the guarantee. */
function refuseForeignFile({ fd, path }: PrivateDescriptor): void {
  if (typeof process.getuid !== 'function') {
    return;
  }
  const { uid } = privateFs.fstat(fd);
  if (uid !== process.getuid()) {
    throw Object.assign(new Error(`refusing foreign-owned artifact ${path} (uid ${uid})`), {
      code: 'EACCES',
    });
  }
}

/** The shared open: no symlinks, no foreign files, mode pinned on the
 *  descriptor before the caller's first byte. A refusal closes the fd
 *  and throws — a planted artifact fails the spawn loudly. */
function openPrivateSync({ path, flags }: PrivateOpen): number {
  const fd = openSync(path, flags | NOFOLLOW, PRIVATE_FILE_MODE);
  try {
    const descriptor = { fd, path };
    refuseForeignFile(descriptor);
    pinPrivateFile(descriptor);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

/** Truncate-write `path` owner-only: 0600 for a new file, and a
 *  pre-existing file's mode is repaired before data lands. The truncate
 *  rides on the VERIFIED descriptor, not the open — O_TRUNC at open
 *  would empty a foreign-owned planted file before the owner check
 *  could refuse it. */
export function writePrivateFileSync({ path, data, exclusive }: PrivateFileWrite): void {
  const excl = exclusive === true ? constants.O_EXCL : 0;
  const fd = openPrivateSync({ path, flags: constants.O_WRONLY | constants.O_CREAT | excl });
  try {
    privateFs.truncate(fd, 0);
    privateFs.write(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Open `path` read-only through the same no-follow, ownership and
 *  mode-pinning checks as private writes — for callers that need the
 *  verified descriptor itself (an O(1) tail probe, not a whole-file read). */
export function openPrivateReadSync({ path }: PrivatePath): number {
  return openPrivateSync({ path, flags: constants.O_RDONLY });
}

/** Read an owner-only artifact through a verified descriptor. The path is
 * checked with the same no-follow and ownership rules as private writes. */
export function readPrivateFileSync({ path }: PrivatePath): string {
  const fd = openPrivateReadSync({ path });
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Append-write `path` owner-only — same create + repair contract as
 *  writePrivateFileSync, with the append offset. `''` pre-creates a
 *  pinned empty file for later appends (shell `>>`, `tee -a`, a
 *  detached fd) to inherit. */
export function appendPrivateFileSync({ path, data }: PrivateFileWrite): void {
  const fd = openPrivateAppendSync({ path: path });
  try {
    privateFs.write(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** Open `path` for append owner-only and hand back the fd — for callers
 *  that keep the descriptor (spawn stdio redirection). The mode is
 *  pinned before the caller's first write. */
export function openPrivateAppendSync({ path }: PrivatePath): number {
  return openPrivateSync({
    path,
    flags: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
  });
}

/** `mkdir -p` pinned owner-only on creation. An existing dir keeps its
 *  mode on purpose — a shared-rig store stays usable. For a missing
 *  chain, mkdir each level and pin 0700 immediately: mkdir applies the
 *  umask to the requested mode, and a 0177 umask strips owner-x off
 *  0700 — recursive mkdir then EACCES's trying to descend through its
 *  own unsearchable intermediate. The pin has to ride between levels,
 *  not after the whole call. */
export function mkdirPrivateSync({ path }: PrivatePath): void {
  if (existsSync(path)) {
    return;
  }
  const missing: string[] = [];
  for (let d = path; !existsSync(d); d = dirname(d)) {
    missing.push(d);
  }
  // pin the LEAF only — intermediate missing levels (a fresh
  // `<git-common>/bro` above `bro/agents/<id>`) are shared ancestors of a
  // checkout other local users may ride; pinning them 0700 would lock those
  // users out of bro/loop, bro/hooks, the mailbox and the registry
  // (bro-frida). They get the default mode; the leaf keeps owner-only.
  const chain = missing.reverse();
  const leaf = chain[chain.length - 1];
  for (const d of chain) {
    try {
      mkdirSync(d, d === leaf ? PRIVATE_DIR_MODE : undefined);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        continue; // creation race — the winner's mode stands
      }
      throw err;
    }
    try {
      if (d === leaf) {
        chmodSync(d, PRIVATE_DIR_MODE);
      } else {
        // intermediates keep the umask's group/other bits, but owner rwx is
        // unconditional — a bit-masking umask (0777) must never strand the
        // chain owner-unusable before the leaf even lands
        chmodSync(d, statSync(d).mode | 0o700);
      }
    } catch (err) {
      warn({ path: d, err });
    }
  }
}
