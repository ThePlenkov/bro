/**
 * Terminal coverage probe (spec bro-1623) — the local-state answer to
 * "is this open PR still owned?". Coverage is at least one of:
 *
 *  - watch coverage   — a live `act wait` marker (any mode)
 *  - debt coverage    — an open bead referencing the PR
 *  - handoff coverage — a recorded handoff naming the owner
 *
 * plus the openness question: a PR that already landed (externally
 * merged/closed) is not uncovered no matter what the markers say.
 * Openness comes from the terminal-state cache read — never a host
 * call: the probe runs inside hooks where the budget is milliseconds
 * and a network round trip is not payable. No terminal observation
 * means assume-open: the false positive costs one `bro act status`
 * look, the false dismissal recreates the incident.
 *
 * Every store read fails open-as-absent: a corrupt marker, a missing
 * beads database, an unwritable probe — none of them may fabricate
 * coverage, and none of them may throw inside a hook.
 */
import { bdTryAsync } from '@broject/core';
import { readHandoff } from './handoff.ts';
import { hasLiveWatchAsync, listWatchesAsync } from './pending-watch.ts';
import { readCachedTerminalState } from './state-cache.ts';
import type { PrTarget } from '@broject/core';

export interface TerminalCoverage {
  /** Terminal cache observation — null means assume-open. */
  terminal: 'MERGED' | 'CLOSED' | null;
  watch: boolean;
  debt: boolean;
  handoff: boolean;
  /** The watch store could not be read — coverage verdicts are
   *  evidence-only, and a hard block on a broken probe is a fabricated
   *  one. */
  probeFailed: boolean;
  /** open-or-unknown AND at least one mechanism. */
  covered: boolean;
  /** The mechanisms that fired — for the guard's evidence line. */
  mechanisms: string[];
}

/** An open bead references the PR — `#<pr>` or a `/pull/<pr>` link in
 *  the title or body. One bd call, json out; no beads database in the
 *  repo is not an error, just no debt coverage. bd failures (wedged
 *  dolt, missing binary) read as no debt coverage — never a throw
 *  inside a hook. */
/** Does one bead's text reference the PR? Static patterns only — the
 *  number is compared numerically, never interpolated into a regex
 *  (scanner-safe by construction). */
function unqualifiedRefHits(text: string, pr: number): boolean {
  return [...text.matchAll(/#(\d{1,7})\b/g)].some(m => Number(m[1]) === pr);
}

function digitTerminated(text: string, idx: number): boolean {
  const after = text.at(idx);
  return after === undefined || after < '0' || after > '9';
}

/** Every url path in the text, scheme+host stripped. Local chars
 *  cannot disambiguate host from group path (`/sub/r` is a substring
 *  of `gitlab.com/group/sub/r`), so the host boundary must come from
 *  the scheme, never from guessing (greptile on #1846). Urls rarely
 *  stand alone as tokens — markdown links wrap them in `](...)`, so
 *  the scan finds them anywhere, bounded by the delimiters that end
 *  a url in prose */
function urlPaths(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^/\s]+(\/[^\s)>"'\]]*)/g)].map(m => m[1]);
}

function qualifiedRefHits(text: string, pr: number, repo: string): boolean {
  // qualified links: exact full-path comparison inside parsed url
  // tokens — github ends /<repo>/pull/<n>, gitlab /<repo>/-/merge_requests/<n>
  // (nested groups included). Substring search cannot work here:
  // `/sub/r` is a suffix of `/group/sub/r`, and only the scheme-anchored
  // host boundary tells the repo path from the noise (greptile on #1846)
  const r = repo.toLowerCase();
  for (const path of urlPaths(text)) {
    const lower = path.toLowerCase();
    for (const kind of ['pull', '-/merge_requests']) {
      const needle = `/${r}/${kind}/${pr}`;
      if (lower.startsWith(needle) && digitTerminated(lower, needle.length)) {
        return true;
      }
    }
  }
  return false;
}

export function beadReferencesPr(
  b: { title?: string; description?: string },
  pr: number,
  repo: string
): boolean {
  const text = `${b.title ?? ''}\n${b.description ?? ''}`;
  return unqualifiedRefHits(text, pr) || qualifiedRefHits(text, pr, repo);
}

// 2s, not the library default: the act connector answers inside a 4s
// budget, and a probe that outlasts it doesn't just lose debt coverage
// — the whole contribution vanishes and the stop goes silent
// (greptile P1 on #1846)
async function debtCoverInner(dir: string, pr: number, repo: string): Promise<boolean> {
  // unfinished debt covers, not only `open`: a claimed bead
  // (in_progress) or a blocked/deferred one still names the PR and
  // owns its remaining work — reading only `open` would drop coverage
  // exactly when someone picked the work up (greptile on #1846).
  // bd's --status filter is single-valued, so the filter is in-code
  const r = await bdTryAsync(['list', '--limit', '0', '--json'], 2000, dir);
  if (r.code !== 0 || r.out.trim() === '') {
    return false;
  }
  const beads = JSON.parse(r.out) as Array<{
    title?: string;
    description?: string;
    status?: string;
  }>;
  return (
    Array.isArray(beads) && beads.some(b => b.status !== 'closed' && beadReferencesPr(b, pr, repo))
  );
}

// the promise-level catch IS the error handling — a wedged bd, a
// missing store, a corrupt json all read as no debt coverage; the
// probe never throws inside a hook
const debtCover = (dir: string, pr: number, repo: string): Promise<boolean> =>
  debtCoverInner(dir, pr, repo).catch(() => false);

/** The full probe for one PR. Async because the watch scan and the bd
 *  call are; total cost is local-only (readdir + optionally one bd
 *  invocation). */
export async function terminalCoverage(
  dir: string,
  t: PrTarget,
  opts?: { excludePids?: number[] }
): Promise<TerminalCoverage> {
  // excludePids: a caller probing for terminal coverage must not count
  // its OWN supervision — drive's per-pass heartbeat dies with the
  // drive, so accepting it makes the coverage ladder a circular no-op
  // in --every mode (greptile on #1850). Foreign live markers stay:
  // their owner's own terminal ladder is exactly the relay the spec
  // means. null keeps the hasLiveWatch contract — unreadable is not
  // evidence either way
  const watchProbe =
    opts?.excludePids === undefined
      ? hasLiveWatchAsync(dir, t.pr).catch(() => null)
      : listWatchesAsync(dir)
          .then(list => {
            const excl = new Set(opts.excludePids);
            return list.some(l => l.alive && l.watch.pr === t.pr && !excl.has(l.watch.pid));
          })
          .catch(() => null);
  const [watch, debt] = await Promise.all([watchProbe, debtCover(dir, t.pr, t.repo)]);
  // null (store unreadable) is not evidence either way: claiming
  // 'watch' would print a lie in the gate's evidence line, claiming
  // no-watch would hard-block sessions on a broken probe. It surfaces
  // as probeFailed and the gate decides — never as coverage (amazon-q
  // on #1846)
  const watchCover = watch === true;
  const hand = readHandoff(dir, t.pr) !== null;
  const terminal = readCachedTerminalState(dir, t);
  const mechanisms: string[] = [];
  if (watchCover) {
    mechanisms.push('watch');
  }
  if (debt) {
    mechanisms.push('debt');
  }
  if (hand) {
    mechanisms.push('handoff');
  }
  const covered = terminal !== null || mechanisms.length > 0;
  return {
    terminal,
    watch: watchCover,
    debt,
    handoff: hand,
    probeFailed: watch === null,
    covered,
    mechanisms,
  };
}
