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
import { hasLiveWatchAsync } from './pending-watch.ts';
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

function qualifiedRefHits(text: string, pr: number, repo: string): boolean {
  // qualified links: the number matches only when the repo does — an
  // other-repo /pull/<n> is that repo's evidence, never this PR's
  return [...text.matchAll(/\/([^/\s]+\/[^/\s]+)\/pull\/(\d{1,7})\b/g)].some(
    m => Number(m[2]) === pr && m[1].toLowerCase() === repo.toLowerCase()
  );
}

function beadReferencesPr(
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
  const r = await bdTryAsync(['list', '--status=open', '--limit', '0', '--json'], 2000, dir);
  if (r.code !== 0 || r.out.trim() === '') {
    return false;
  }
  const beads = JSON.parse(r.out) as Array<{ title?: string; description?: string }>;
  return Array.isArray(beads) && beads.some(b => beadReferencesPr(b, pr, repo));
}

// the promise-level catch IS the error handling — a wedged bd, a
// missing store, a corrupt json all read as no debt coverage; the
// probe never throws inside a hook
const debtCover = (dir: string, pr: number, repo: string): Promise<boolean> =>
  debtCoverInner(dir, pr, repo).catch(() => false);

/** The full probe for one PR. Async because the watch scan and the bd
 *  call are; total cost is local-only (readdir + optionally one bd
 *  invocation). */
export async function terminalCoverage(dir: string, t: PrTarget): Promise<TerminalCoverage> {
  const [watch, debt] = await Promise.all([
    hasLiveWatchAsync(dir, t.pr).catch(() => null),
    debtCover(dir, t.pr, t.repo),
  ]);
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
