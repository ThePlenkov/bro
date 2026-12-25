/**
 * Handoff records — terminal coverage's third mechanism (spec
 * bro-1623). When a session or a machine loop stops owning an open PR
 * without landing it, the continuation belongs to a named owner; the
 * record is what makes that ownership visible to the coverage probe
 * after the session is gone. One JSON file per PR in
 * `<git-common-dir>/bro/handoffs/<pr>.json` — a local file, not a
 * bead: handoffs must work in repos without `.beads`, and bead-queue
 * hygiene must not cancel a handoff.
 *
 * A record is deleted by `clearHandoff` — when the PR lands, when the
 * owner takes the PR back under watch/debt coverage, or when the
 * handoff is explicitly superseded. Records never expire on their
 * own: a stale handoff is still coverage, because the alternative —
 * silent expiry — recreates the uncovered state bro-1623 exists to
 * prevent.
 *
 * Fail-open throughout: no git dir, unwritable store — the write
 * reports null and the probe treats the store as empty; a hook or a
 * settle must never fail because a coverage record could not land.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GIT_SYNC_PROBE_TIMEOUT_MS, stateCommonDir } from '@broject/core';

export interface HandoffRecord {
  pr: number;
  /** Who owns the continuation — a handle, a session id, or `drive`. */
  owner: string;
  /** The blocker names at handoff time — the finding's payload. */
  blockers: string[];
  /** Free-form context — why the handoff, what the owner must know. */
  note?: string;
  recordedAt: number;
}

function handoffsDir(dir: string): string | null {
  const common = stateCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  return common === null ? null : join(common, 'bro', 'handoffs');
}

function recordPath(dir: string, pr: number): string | null {
  const root = handoffsDir(dir);
  return root === null ? null : join(root, `${pr}.json`);
}

/** Write (or supersede) the handoff record for `pr` — the path written,
 *  or null when the store is unreachable. Atomic via rename-free
 *  single write: the file is small enough that a torn write is the
 *  caller's least worry, and a corrupt read fails open as uncovered. */
export function writeHandoff(
  dir: string,
  pr: number,
  rec: { owner: string; blockers?: string[]; note?: string }
): string | null {
  const path = recordPath(dir, pr);
  if (path === null || rec.owner === '') {
    return null;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- store paths derive from the git common dir plus an integer PR; dynamic config-root paths are the design, same contract as bro/watches + bro/act-state
    mkdirSync(handoffsDir(dir) as string, { recursive: true });
    const body: HandoffRecord = {
      pr,
      owner: rec.owner,
      blockers: rec.blockers ?? [],
      ...(rec.note === undefined ? {} : { note: rec.note }),
      recordedAt: Date.now(),
    };
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- store paths derive from the git common dir plus an integer PR; dynamic config-root paths are the design, same contract as bro/watches + bro/act-state
    writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
    return path;
  } catch {
    return null;
  }
}

/** The recorded handoff for `pr`, or null — absent, unreadable, or
 *  corrupt all read as no-coverage: the probe never fabricates a
 *  handoff out of a broken store. A record for a different PR (a
 *  renamed file) is not this PR's coverage either. */
export function readHandoff(dir: string, pr: number): HandoffRecord | null {
  const path = recordPath(dir, pr);
  if (path === null) {
    return null;
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- store paths derive from the git common dir plus an integer PR; dynamic config-root paths are the design, same contract as bro/watches + bro/act-state
    const rec = JSON.parse(readFileSync(path, 'utf8')) as Partial<HandoffRecord>;
    if (rec.pr !== pr || typeof rec.owner !== 'string' || rec.owner === '') {
      return null;
    }
    return {
      pr,
      owner: rec.owner,
      blockers: Array.isArray(rec.blockers) ? rec.blockers.filter(b => typeof b === 'string') : [],
      ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
      recordedAt: typeof rec.recordedAt === 'number' ? rec.recordedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Drop the record — the PR landed, or coverage moved to another
 *  mechanism. Best-effort: an absent file is already cleared. */
export function clearHandoff(dir: string, pr: number): void {
  const path = recordPath(dir, pr);
  if (path === null) {
    return;
  }
  try {
    rmSync(path, { force: true });
  } catch {
    // a failed clear leaves a stale record — still coverage, never a crash
  }
}

/** Every recorded handoff in the store — the session-end sweep's
 *  inventory. An unreadable store is an empty one (fail-open). */
export function listHandoffs(dir: string): HandoffRecord[] {
  const root = handoffsDir(dir);
  if (root === null) {
    return [];
  }
  try {
    const out: HandoffRecord[] = [];
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- store paths derive from the git common dir plus an integer PR; dynamic config-root paths are the design, same contract as bro/watches + bro/act-state
    for (const f of readdirSync(root)) {
      const m = /^(\d+)\.json$/.exec(f);
      if (m) {
        const rec = readHandoff(dir, Number(m[1]));
        if (rec !== null) {
          out.push(rec);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}
