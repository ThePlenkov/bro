/**
 * Hook-path file caches (spec: specs/bro-gwh2a.md). Each `bro hooks`
 * event is a fresh process, so "serve N calls from memory" is a small
 * JSON record under `<git-common>/bro/hooks/cache/` — parsed once per
 * content fingerprint, read back by every later invocation.
 *
 * Fail-open everywhere: a corrupt/unreadable/missing record is a miss,
 * a failed write is dropped, nothing here may throw or stall the hook.
 * `BRO_HOOK_CACHE=0` disables all of it (debug escape hatch).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import {
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  rm as rmAsync,
  stat as statAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { GIT_SYNC_PROBE_TIMEOUT_MS, gitCommonDir, gitCommonDirAsync } from './git.ts';
import { writePrivateFileSync } from './private-files.ts';

/** One fingerprinted path — `exists` false means "this file was absent
 *  at scan time"; appearing later must invalidate. Stats ride along on
 *  existing files (mtimeMs + size, both exact-compared on reads). */
export interface FileProbe {
  path: string;
  exists: boolean;
  mtimeMs?: number;
  size?: number;
}

export function hookCacheEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRO_HOOK_CACHE !== '0';
}

/** `<git-common>/bro/hooks/cache` — null outside a repo (cache silently
 *  off, matching the lessons/drills snapshot behavior). The probe is
 *  budget-bounded: a stalled mount reads as "no repo" rather than
 *  hanging the hook. `dir` need not be resolved; gitCommonDir handles
 *  the relative/ambient-env cases. */
export function hookCacheDir(dir: string): string | null {
  if (!hookCacheEnabled()) {
    return null;
  }
  try {
    return cacheDirOfCommon(gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS));
  } catch {
    return null;
  }
}

/** The pure tail both hookCacheDir twins share. */
function cacheDirOfCommon(common: string | null): string | null {
  return common === null ? null : join(common, 'bro', 'hooks', 'cache');
}

/** Async `hookCacheDir` — the probe-path twin: the sync form's spawnSync
 *  freezes a parallel sweep, so async callers (config discovery inside
 *  archive probes) take this one. Same fail-open contract. */
export async function hookCacheDirAsync(dir: string): Promise<string | null> {
  if (!hookCacheEnabled()) {
    return null;
  }
  try {
    return cacheDirOfCommon(await gitCommonDirAsync(dir, GIT_SYNC_PROBE_TIMEOUT_MS));
  } catch {
    return null;
  }
}

/** First-8-hex sha256 of the input — cache-file names never carry raw
 *  paths (spaces, unicode, length) or session ids. */
export function cacheKey(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/** The pure decode both readCacheFile twins share — a non-object
 *  root is not a cache record. */
function cacheRecordOfText(text: string): Record<string, unknown> | undefined {
  const raw: unknown = JSON.parse(text);
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

/** Parse one cache record; undefined on missing/corrupt/wrong-shape. */
export function readCacheFile(file: string): Record<string, unknown> | undefined {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the sha256-named hook-cache record of the scan's own dir key
    return cacheRecordOfText(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Files older than this under the cache prefixes get swept on write —
 *  session-keyed records must not accumulate. Best-effort. */
const CACHE_SWEEP_MS = 24 * 60 * 60 * 1000;

/** Bounded exclusive-tmp attempts — an attacker who preplants every
 *  retry name in a writable cache dir degrades the write to a recompute
 *  (fail-open), never to a followed symlink. */
const TMP_WRITE_ATTEMPTS = 5;

/** Tmp names stay pid-keyed (a reader/sweep can tell them apart) with a
 *  counter suffix per retry — the first name is the legacy one, later
 *  attempts step aside from whatever occupies it. */
function cacheTmpPath(file: string, attempt: number): string {
  return attempt === 0 ? `${file}.${process.pid}.tmp` : `${file}.${process.pid}.${attempt}.tmp`;
}

/** Create the tmp record EXCLUSIVELY (O_EXCL — 'wx'): any pre-existing
 *  name — a planted symlink above all — refuses the open instead of
 *  being followed to a victim or truncated. On EEXIST a fresh counter
 *  name retires the collision; the last failure throws into the
 *  never-throws boundary. The rename onto the record path is atomic and
 *  not part of the race. */
function writeCacheTmpSync(file: string, data: string): string {
  for (let attempt = 0; attempt < TMP_WRITE_ATTEMPTS; attempt++) {
    const tmp = cacheTmpPath(file, attempt);
    try {
      writePrivateFileSync({ path: tmp, data, exclusive: true });
      return tmp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }
  throw new Error('cache tmp names exhausted');
}

/** Atomic write (tmp + rename — the snapshot contract: a reader mid-
 *  write sees the old record or none, never a torn one) plus the
 *  opportunistic same-prefix sweep. Records carry full config/guard
 *  payloads, so the write is owner-only and the tmp create is EXCLUSIVE
 *  (0600 via the private-files contract, O_EXCL against planted tmp
 *  names — a symlinked tmp is retried around, never followed).
 *  Never throws. */
export function writeCacheFile(file: string, record: object, prefix: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = writeCacheTmpSync(file, JSON.stringify(record));
    renameSync(tmp, file);
    const dir = dirname(file);
    const cutoff = Date.now() - CACHE_SWEEP_MS;
    for (const f of readdirSync(dir)) {
      try {
        if (f.startsWith(prefix) && statSync(join(dir, f)).mtimeMs < cutoff) {
          rmSync(join(dir, f), { force: true });
        }
      } catch {
        // sweep is best-effort
      }
    }
  } catch {
    // caching is best-effort — a failed write degrades to recompute
  }
}

/** Snapshot one path — statSync only when it exists (missing is the
 *  common case and stays one syscall). */
/** The pure hit shape both statProbe twins share. */
function probeHit(path: string, st: { mtimeMs: number; size: number }): FileProbe {
  return { path, exists: true, mtimeMs: st.mtimeMs, size: st.size };
}

export function statProbe(path: string): FileProbe {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is a config-scan candidate or cache-record fingerprint, never caller input
    return probeHit(path, statSync(path));
  } catch {
    return { path, exists: false };
  }
}

/** One recorded probe against its fresh stat — the pure comparison
 *  both probesHold twins share. */
function probeHolds(recorded: FileProbe, now: FileProbe): boolean {
  if (typeof recorded.path !== 'string' || typeof recorded.exists !== 'boolean') {
    return false;
  }
  if (now.exists !== recorded.exists) {
    return false;
  }
  return !now.exists || (now.mtimeMs === recorded.mtimeMs && now.size === recorded.size);
}

/** Every recorded probe still holds? A flipped existence bit or a
 *  changed mtime/size anywhere misses. A recorded-exists path missing
 *  its stats is doubt → stale (fail-safe toward rescan). */
export function probesHold(probes: readonly FileProbe[]): boolean {
  for (const p of probes) {
    if (!probeHolds(p, statProbe(p.path))) {
      return false;
    }
  }
  return true;
}

/** Async `statProbe` — the probe-path twin for parallel sweeps. */
export async function statProbeAsync(path: string): Promise<FileProbe> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is a config-scan candidate or cache-record fingerprint, never caller input
  const stats = await statAsync(path).catch(() => undefined);
  if (stats === undefined) return { path, exists: false };
  return probeHit(path, stats);
}

/** Async `probesHold` — the stats overlap rather than serializing. */
export async function probesHoldAsync(probes: readonly FileProbe[]): Promise<boolean> {
  const verdicts = await Promise.all(
    probes.map(async p => probeHolds(p, await statProbeAsync(p.path)))
  );
  return verdicts.every(Boolean);
}

/** Async `readCacheFile` — same undefined-on-any-failure contract. */
export async function readCacheFileAsync(
  file: string
): Promise<Record<string, unknown> | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the sha256-named hook-cache record of the scan's own dir key
  const text = await readFileAsync(file, 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return cacheRecordOfText(text);
  } catch {
    return undefined;
  }
}

/** Deep JSON-data check — a record that can't round-trip (functions,
 *  symbols, cycles, undefined-in-object, non-finite numbers, sparse
 *  arrays) must not be written: the read side would silently see
 *  different values than the live scan. */
function isJsonPrimitive(v: unknown): boolean {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') {
    return true;
  }
  // NaN and ±Infinity serialize as null — only finite numbers round-trip.
  return typeof v === 'number' && Number.isFinite(v);
}

function isJsonArray(v: readonly unknown[], depth: number): boolean {
  // Neither check alone suffices: every() skips holes, and a hole
  // plus an extra prop nets the right key count — while
  // JSON.stringify writes the hole as null and drops the prop. The
  // key count must equal length (no non-index own enumerable keys
  // riding along) AND every index must be present (`i in v` — a
  // hole reads absent).
  if (Object.keys(v).length !== v.length) {
    return false;
  }
  for (let i = 0; i < v.length; i++) {
    if (!(i in v) || !isJsonData(v[i], depth + 1)) {
      return false;
    }
  }
  return true;
}

function isJsonObject(v: object, depth: number): boolean {
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.values(v as Record<string, unknown>).every(item => isJsonData(item, depth + 1));
}

export function isJsonData(v: unknown, depth = 0): boolean {
  if (isJsonPrimitive(v)) {
    return true;
  }
  if (depth > 32) {
    return false;
  }
  if (Array.isArray(v)) {
    return isJsonArray(v, depth);
  }
  if (typeof v === 'object' && v !== null) {
    return isJsonObject(v, depth);
  }
  return false;
}

/** Resolve + hash pair used by the per-repo caches — the record's `dir`
 *  check and the filename share it so a same-named worktree can never
 *  read a sibling's record. */
export function resolvedDirHash(dir: string): { dir: string; hash: string } {
  const d = resolve(dir);
  return { dir: d, hash: cacheKey(d) };
}

/** The async exclusive-tmp twin — 'wx' is O_EXCL, so a planted symlink
 *  or file at the tmp name refuses the create outright. No unlink-first:
 *  the unlink-then-write window IS the race (an attacker re-plants the
 *  symlink in between and the write follows it). */
async function writeCacheTmpAsync(file: string, data: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < TMP_WRITE_ATTEMPTS; attempt++) {
    const tmp = cacheTmpPath(file, attempt);
    // error-as-value: writeFileAsync resolves undefined, so a defined
    // result here IS the rejection — no throw inside an async body, the
    // exhaustion/collision outcome degrades to recompute by contract
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- paths derive from the sha256-named hook-cache record of the scan's own dir key
    const err = await writeFileAsync(tmp, data, { flag: 'wx', mode: 0o600 }).catch(
      (e: unknown) => e
    );
    if (err === undefined) {
      return tmp;
    }
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      return undefined;
    }
  }
  return undefined;
}

/** The throwing IO half of async writeCacheFile — the public wrapper owns
 *  the never-throws boundary. */
async function writeCacheFileIo(file: string, record: object, prefix: string): Promise<void> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- file is the sha256-named hook-cache record of the scan's own dir key
  await mkdirAsync(dirname(file), { recursive: true });
  const tmp = await writeCacheTmpAsync(file, JSON.stringify(record));
  if (tmp === undefined) {
    return; // tmp names exhausted or unwritable — the miss degrades to recompute
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- paths derive from the sha256-named hook-cache record of the scan's own dir key
  await renameAsync(tmp, file);
  const dir = dirname(file);
  const cutoff = Date.now() - CACHE_SWEEP_MS;
  await Promise.all(
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- dir is the cache record's own dirname
    (await readdirAsync(dir)).map(async f => {
      try {
        if (!f.startsWith(prefix)) {
          return;
        }
        const path = join(dir, f);
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- path joins the cache dirname with one readdir entry
        if ((await statAsync(path)).mtimeMs < cutoff) {
          await rmAsync(path, { force: true });
        }
      } catch {
        // sweep is best-effort
      }
    })
  );
}

/** Async `writeCacheFile` — same atomic tmp+rename contract and the
 *  same opportunistic sweep, with the IO overlapped. Owner-only mode
 *  is pinned by the exclusive create itself — an O_EXCL tmp is always
 *  fresh, so its 0600 create-mode is never inherited from a plant.
 *  Never throws. */
export async function writeCacheFileAsync(
  file: string,
  record: object,
  prefix: string
): Promise<void> {
  // caching is best-effort — the boundary converts any IO failure to a
  // value and a failed write degrades to recompute, never a rejection
  const failure = await writeCacheFileIo(file, record, prefix).catch(() => true);
  if (failure === true) return;
}
