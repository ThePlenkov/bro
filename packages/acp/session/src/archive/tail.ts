/** The archive feed — the byte-windowed tail read and the JSONL row
 *  parse every `.events.jsonl` consumer shares. */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { ArchiveRow } from './rows.ts';

/** The open-tail cap — a dead session's archive or log can run to
 *  megabytes; the pane scrolls back through the last chunk, not the
 *  corpus. */
export const TAIL_BYTES = 64 * 1024;

/** statSync().size or 0 — the tail math's floor. */
export function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** A chunk of an append-only file — from byte `from` to EOF. `buf`
 *  is the raw slice; boundary math must run on it — string indices
 *  count code units, the offsets on disk count bytes, and a torn
 *  head can surface as U+FFFD that no string-side length recovers. */
export function readTailSlice(
  path: string,
  from: number
): { buf: Buffer; size: number } | undefined {
  let fd: number;
  let size: number;
  try {
    size = statSync(path).size;
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    const start = Math.min(Math.max(0, from), size);
    const len = size - start;
    if (len === 0) return { buf: Buffer.alloc(0), size };
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    return { buf, size };
  } finally {
    closeSync(fd);
  }
}

/** Read a slice and advance only through the caller's complete-byte
 * boundary. The shared offset/truncation posture keeps live tail pumps
 * from duplicating this bookkeeping in every consumer. */
export function readTailPart(
  path: string,
  from: number,
  complete: (buf: Buffer) => number
): { buf: Buffer; size: number; end: number; offset: number } | undefined {
  const slice = readTailSlice(path, from);
  if (slice === undefined) return undefined;
  const end = complete(slice.buf);
  return {
    ...slice,
    end,
    offset: end === 0 ? Math.min(from, slice.size) : from + end,
  };
}

/** The arm-time meta scan — the rows a tail-windowed replay never
 *  carries, in file order: every `config_option_update` (the model
 *  lands once at the session's START, megabytes before the window)
 *  plus the archive's LAST `usage_update` (the bar's current ctx/cost
 *  when no usage row survives inside the window). Both are replacement
 *  state in the reducer — never deltas, never item annotations — so
 *  feeding them after the replay is idempotent and ordering-safe.
 *  `config_options_replaced` is deliberately absent: the session-update
 *  dispatch never reduces it, so the row would be inert weight. Rows
 *  whose configOptions payload is not an array are malformed and drop
 *  here — the reducer would throw the whole feed over them. Lines
 *  pre-filter by substring: a megabyte archive costs a scan, not a
 *  full parse. */
export function metaScanRows(text: string): ArchiveRow[] {
  const rows: ArchiveRow[] = [];
  let lastUsage: ArchiveRow | undefined;
  for (const line of text.split('\n')) {
    const isConfig = line.includes('config_option_update');
    const isUsage = !isConfig && line.includes('usage_update');
    if (!isConfig && !isUsage) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // partial line — the live tail picks it up once complete
    }
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const r = row as ArchiveRow;
    if (r.kind !== 'update') continue;
    const upd = r.update as { sessionUpdate?: string; configOptions?: unknown } | undefined;
    if (
      isConfig &&
      upd?.sessionUpdate === 'config_option_update' &&
      Array.isArray(upd.configOptions)
    ) {
      rows.push(r);
    } else if (isUsage && upd?.sessionUpdate === 'usage_update') {
      lastUsage = r;
    }
  }
  if (lastUsage !== undefined) rows.push(lastUsage);
  return rows;
}

/** Every complete JSONL row in a slice — blank lines skip, a torn
 *  tail row (still being written) drops and the next complete read
 *  picks it up. Non-record values (a stray `null` or `[...]` line)
 *  drop too — `feed()` reads `row.kind` unconditionally. */
export function parseArchiveRows(text: string): ArchiveRow[] {
  const rows: ArchiveRow[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    try {
      const row: unknown = JSON.parse(line);
      if (typeof row === 'object' && row !== null && !Array.isArray(row)) {
        rows.push(row as ArchiveRow);
      }
    } catch {
      // partial line — dropped until the row completes on disk
    }
  }
  return rows;
}

/** The complete-line boundary of a slice — the BYTE count through
 *  the last `\n` (0 when nothing terminates yet). A resume reader
 *  advances its offset by exactly this so a torn tail row (writer
 *  mid-append) re-reads whole on the next pump instead of being
 *  split and lost. Operates on the raw buffer: a `\n` byte can never
 *  sit inside a multi-byte sequence, so the result always lands on
 *  a real line boundary — code-unit math does not. */
export function completePart(buf: Buffer): number {
  return buf.lastIndexOf(0x0a) + 1;
}

/** Byte count through the last complete UTF-8 character — a slice that
 *  ends mid-sequence holds the partial bytes back (they'd decode as
 *  U+FFFD while the offset advanced past them) so the next pump re-reads
 *  them once the writer completes the char. */
export function utf8End(buf: Buffer): number {
  let i = buf.length;
  while (i > 0 && i > buf.length - 4 && (buf[i - 1] & 0xc0) === 0x80) i--;
  if (i === 0) return buf.length;
  const lead = buf[i - 1];
  if ((lead & 0x80) === 0) return buf.length;
  const need =
    (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return i - 1 + need <= buf.length ? buf.length : i - 1;
}

/** The tail-windowed slice of an append-only file — at most `cap`
 *  bytes ending at EOF (`cap <= 0` reads the whole file), advanced
 *  past the first (partial) line so a mid-file read never starts
 *  mid-record. `offset` is where the live pump resumes. */
export function tailWindow(
  path: string,
  cap = TAIL_BYTES
): { text: string; offset: number } | undefined {
  const from = cap <= 0 ? 0 : Math.max(0, sizeOf(path) - cap);
  const slice = readTailSlice(path, from);
  if (slice === undefined) return undefined;
  const start = from > 0 ? slice.buf.indexOf(0x0a) + 1 : 0;
  const end = completePart(slice.buf);
  return {
    text: slice.buf.subarray(start, end).toString('utf8'),
    offset: from + end,
  };
}

/** One replay of an archive's tail — the bounded window, parsed to
 *  rows. The duplicated "window + boundary-skip + parse" pump three
 *  frontends carried, converged: replay via this, then ride appends
 *  with readTailSlice + parseArchiveRows from `offset`. */
export function tailArchive(
  path: string,
  cap = TAIL_BYTES
): { rows: ArchiveRow[]; offset: number } | undefined {
  const w = tailWindow(path, cap);
  return w === undefined ? undefined : { rows: parseArchiveRows(w.text), offset: w.offset };
}
