/**
 * The act connector — the review-gate capability's contribution to the
 * agent lifecycle: the current PR's gate state at session start, a PR
 * URL in a prompt → its gate snapshot, and the stop-gate blocker when
 * the session armed 'act'. All host access goes through the resolved
 * ReviewFacade; this connector owns no vendor calls.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GIT_SYNC_PROBE_TIMEOUT_MS,
  gitCommonDir,
  loadConfig,
  reviewHost,
  type Connector,
  type ConnectorHooks,
  type GateContribution,
  type PrTarget,
} from '@broject/core';
import { terminalCoverage, type TerminalCoverage } from './coverage.ts';
import { clearHandoff, listHandoffs } from './handoff.ts';
import { checkHistory } from './check-history.ts';
import { bareUrl } from './wait.ts';
import { evaluateExitGate } from './exit-gate.ts';
import { mergeSlotHolderAsync } from './merge-slot.ts';
import {
  hasLiveWatchAsync,
  listWatchesAsync,
  watchMarkerKind,
  watchRetire,
  type ListedWatch,
} from './pending-watch.ts';
import { fetchPrActState } from './state.ts';
import { prStateCache, readCachedTerminalState } from './state-cache.ts';

/** The bound-dir PR — async when the host has the twin, else a resolved
 *  sync call (a facade without currentPrAsync still answers, just not
 *  non-blocking). */
const currentPr = (rev: ReturnType<typeof reviewHost>) =>
  rev.currentPrAsync === undefined ? Promise.resolve(rev.currentPr()) : rev.currentPrAsync();

const resolvedRepo = (rev: ReturnType<typeof reviewHost>) =>
  rev.resolveRepoAsync === undefined
    ? Promise.resolve(rev.resolveRepo([]))
    : rev.resolveRepoAsync([]);

/** One-line gate summary for a PR — null when no PR/host resolves. */
async function gateLine(dir: string, target?: PrTarget): Promise<string | null> {
  try {
    const cfg = loadConfig(dir);
    // Hook probes are not operator surfaces — facade-resolution advice
    // must never become per-event stderr noise.
    const rev = reviewHost(dir, cfg.connectors, { quiet: true });
    let t = target;
    if (!t) {
      const cur = await currentPr(rev);
      if (!cur || cur.state !== 'OPEN') {
        return null;
      }
      t = { repo: await resolvedRepo(rev), pr: cur.pr };
    }
    const state = await fetchPrActState(rev, t, {
      ignoreChecks: cfg.act.ignoreChecks,
      checkHistory: checkHistory(dir),
      maxRounds: cfg.act.maxRounds,
      docsPaths: cfg.act.docsPaths,
      docsMaxRounds: cfg.act.docsMaxRounds,
      requireApproval: cfg.act.requireApproval,
      approvers: cfg.act.approvers,
      botPatterns: cfg.act.botPatterns,
      noteReviewers: cfg.act.noteReviewers,
      // the feed serves most probes; lockWaitMs 0 keeps a budgeted hook
      // from ever queuing behind a peer's in-flight fetch
      stateCache: prStateCache(dir, { lockWaitMs: 0 }),
    });
    const gate = evaluateExitGate(state, { requireApproval: cfg.act.requireApproval });
    const link = rev.prLink(t.repo, state.pr);
    const alertSuffix = gate.alerts.length === 0 ? '' : `; alert: ${gate.alerts.join('; ')}`;
    return gate.ok
      ? `pr ${link}: gate OK${alertSuffix}`
      : `pr ${link}: gate BLOCKED (${gate.blockers.join('; ')})${alertSuffix} — \`bro act status\``;
  } catch {
    return null;
  }
}

interface PrProbe {
  pr: number;
  url: string;
  repo: string;
  gate: ReturnType<typeof evaluateExitGate>;
}

/** Current-branch open PR + its gate, or null when absent/closed. */
async function prProbe(dir: string): Promise<PrProbe | null> {
  try {
    const cfg = loadConfig(dir);
    const rev = reviewHost(dir, cfg.connectors, { quiet: true });
    const cur = await currentPr(rev);
    if (!cur || cur.state !== 'OPEN') {
      return null;
    }
    const repo = await resolvedRepo(rev);
    const state = await fetchPrActState(
      rev,
      { repo, pr: cur.pr },
      {
        ignoreChecks: cfg.act.ignoreChecks,
        checkHistory: checkHistory(dir),
        maxRounds: cfg.act.maxRounds,
        docsPaths: cfg.act.docsPaths,
        docsMaxRounds: cfg.act.docsMaxRounds,
        requireApproval: cfg.act.requireApproval,
        approvers: cfg.act.approvers,
        botPatterns: cfg.act.botPatterns,
        noteReviewers: cfg.act.noteReviewers,
        stateCache: prStateCache(dir, { lockWaitMs: 0 }),
      }
    );
    // The same gate `bro act status` enforces: open threads, pending/failed
    // CI and AI reviewers, SAST findings, unknown mergeability, BEHIND.
    return {
      pr: cur.pr,
      url: cur.url,
      repo,
      gate: evaluateExitGate(state, { requireApproval: cfg.act.requireApproval }),
    };
  } catch {
    // no repo/PR/auth — nothing to gate on
    return null;
  }
}

/** Merge-slot holder line — a session seeing the slot held knows not to
 *  start a merge right now. Fail-open: no beads → no line. */
async function mergeSlotLine(): Promise<string | null> {
  try {
    const holder = await mergeSlotHolderAsync();
    return holder ? `merge slot: held by ${holder} — serialize merges via \`bro act merge\`` : null;
  } catch {
    return null;
  }
}

/** The line a settled watch marker earns at session start — null when
 *  the marker is skipped because the retire claim lost to a racing
 *  session start. */
function staleWatchLine({ watch, file, reported }: ListedWatch): string | null {
  // the retire is an atomic claim — a racing session start already
  // reporting this stale promise loses the rename and skips it. An
  // already-retired marker still re-flags: the claim proves nothing
  // about delivery, so a warning dropped with its session (hook
  // budget, crash) resurfaces until the marker ages out.
  if (reported !== true && !watchRetire(file)) {
    return null;
  }
  if (watch.verdict === 'blocked') {
    // a settled blocked wait is a finding, not a broken promise —
    // name the blockers; a fresh `bro act wait` supersedes it
    const list = (watch.blockers ?? []).join('; ');
    return (
      `${bareUrl(watch.link)}\nact wait settled BLOCKED${list === '' ? '' : ` — ${list}`} — ` +
      `\`bro act threads ${watch.pr}\` lists them`
    );
  }
  const mode = watch.merge ? ' (was set to merge on green)' : '';
  const kind = watchMarkerKind(file, watch);
  // a bare `act wait` resurrects through `act rearm`; a supervisor
  // heartbeat belongs to the supervisor's own restart story —
  // pointing a dead drive's marker at rearm would report a recovery
  // that never happens. The recorded merge mode is part of the
  // promise: a supervisor that ran --no-merge (or drive.merge:
  // 'never') restarted bare would merge PRs it only ever watched
  const noMerge = watch.merge ? '' : ' --no-merge';
  const restart = kind === 'loop' ? 'bro loop' : `bro ${kind} --every${noMerge}`;
  return (
    `${bareUrl(watch.link)}\nstale act watch${mode} — ` +
    `run \`bro act status ${watch.pr}\` before anything else; ` +
    (kind === 'wait'
      ? 'the watching session died; `bro act rearm` resurrects it, '
      : `the '${kind}' supervisor died — restart it (\`${restart}\`); `) +
    `the status output is the work item`
  );
}

/** Pending-watch markers left by `bro act wait`: a dead pid means the
 *  session that promised to watch died mid-poll — flag the stale promise
 *  and retire the marker to claim the report. The claim says nothing
 *  about delivery, so a retired marker keeps re-flagging on later
 *  session starts until it ages out. A live pid is parallel work —
 *  passive context only. */
async function watchLines(dir: string): Promise<string[]> {
  try {
    const out: string[] = [];
    for (const listed of await listWatchesAsync(dir)) {
      if (listed.alive) {
        out.push(
          `act watch active on ${listed.watch.link} (pid ${listed.watch.pid}) — another process is polling`
        );
        continue;
      }
      const line = staleWatchLine(listed);
      if (line !== null) {
        out.push(line);
      }
    }
    return out;
  } catch {
    // detection is passive — a probe failure must not break rehydrate
    return [];
  }
}

/** The current-branch PR's stop-gate contribution — coverage-aware
 *  (spec bro-1623): a covered PR's continuation is owned (watch/debt/
 *  handoff, or it already landed), so a red gate reads as the owner's
 *  work queue — an armed hint, not this session's hard stop. Uncovered
 *  stays the hard stop it always was. Null when nothing is owed. */
function blockedGateContribution(
  p: PrProbe,
  cov: TerminalCoverage,
  head: string,
  watchNote: string
): GateContribution {
  const line = `${head}: ${p.gate.blockers.join('; ')}`;
  const coverNote = cov.covered ? `covered by ${cov.mechanisms.join('+') || 'terminal state'}` : '';
  // a broken probe is not evidence of missing coverage: the hard
  // block is reserved for a probe that actually answered (amazon-q
  // on #1846 — fail-open means no fabricated blocks, not fabricated
  // coverage)
  let hardBlock = false;
  if (!cov.covered) {
    hardBlock = !cov.probeFailed;
  }
  return {
    aspect: 'act',
    ...(hardBlock
      ? {
          block:
            `${line} (${watchNote}) — ` +
            'two policies, never one: review threads — fix inline or defer ' +
            'to a debt bead (reply + resolve), and past the round cap ' +
            '(act.maxRounds — tighter on docs-only PRs) only defer counts. ' +
            'The cap governs THREADS ONLY: a failing check is never covered ' +
            'by it and stays work until green — and never explain a red ' +
            'check away without running the local oracle at least once ' +
            '(cs check / Sonar public API / Codacy annotations via gh). ' +
            'List with `bro act threads`; recheck `bro act status`. ' +
            `Or pass ownership: \`bro act handoff ${p.pr} --owner <who>\` ` +
            'records the continuation',
        }
      : {}),
    armedHint: cov.covered ? `${line} (${coverNote})` : undefined,
    passive: `${line} (${watchNote}; current branch — this session did not touch it)`,
  };
}

function uncoveredGreenContribution(
  p: PrProbe,
  cov: TerminalCoverage,
  head: string
): GateContribution {
  // green gate is not "done" — a pushed PR ends the turn only while
  // somebody keeps polling it. A turn-bound `act wait` dies with the
  // turn (bro-97lk): the block points at the self-detaching form
  // (bro-b16er).
  const line = `${head}: gate OK but no live act watch`;
  if (cov.probeFailed) {
    // no evidence either way — a hard block here asserts the watcher
    // is absent, which a broken probe cannot know (greptile on the
    // round-2 head). Same fail-open as the red path.
    return {
      aspect: 'act',
      armedHint: `${line} — watch store unreadable; verify by hand: \`bro act status ${p.pr}\``,
      passive: `${line} (probe failed; current branch — this session did not touch it)`,
    };
  }
  return {
    aspect: 'act',
    block:
      `${line} — arm one: \`bro act wait ${p.pr} --merge --cleanup --detach\` ` +
      '(a watcher in a turn-bound shell dies with the turn); or state ' +
      'the exact open state and stop again',
    passive: `${line} (current branch — this session did not touch it)`,
  };
}

function branchGateContribution(p: PrProbe, cov: TerminalCoverage): GateContribution | null {
  const head = `bro: PR [#${p.pr}](${p.url})`;
  const watchNote = cov.watch ? 'live act watch' : 'no live act watch';
  if (!p.gate.ok) {
    return blockedGateContribution(p, cov, head, watchNote);
  }
  if (cov.covered) {
    return null;
  }
  return uncoveredGreenContribution(p, cov, head);
}

/** The repo slug the coverage sweep probes with — the current-branch
 *  probe's when there is one, else one resolution for the whole sweep.
 *  '' on resolution failure: cache reads miss, the probe degrades to
 *  assume-open, and the sweep still answers from the stores. */
async function sweepRepoSlug(dir: string, p: PrProbe | null): Promise<string> {
  if (p) {
    return p.repo;
  }
  try {
    const rev = reviewHost(dir, loadConfig(dir).connectors, { quiet: true });
    return await resolvedRepo(rev);
  } catch {
    return '';
  }
}

/** bro-1623 sweep: the current-branch probe covers one PR — an
 *  orchestrator acting on several owns them all. The act-arm marker's
 *  detail lines name every PR this session touched; anything still
 *  open-or-unknown with zero coverage blocks the stop. Same-repo only:
 *  the arm record lives in this repo's common dir, so a foreign PR
 *  number cannot appear here. */
async function coverageSweepContributions(
  ctx: Parameters<NonNullable<ConnectorHooks['stopGate']>>[0],
  p: PrProbe | null
): Promise<GateContribution[]> {
  const out: GateContribution[] = [];
  const prs = actedPrs(ctx.dir, ctx.sessionId).filter(pr => pr !== p?.pr);
  if (prs.length === 0) {
    return out;
  }
  const repo = await sweepRepoSlug(ctx.dir, p);
  for (const pr of prs) {
    const cov = await terminalCoverage(ctx.dir, { repo, pr });
    if (cov.covered) {
      continue;
    }
    if (cov.probeFailed) {
      // no evidence either way — the sweep must not fabricate a hard
      // stop on a broken probe; the session still hears the open loop
      out.push({
        aspect: 'act',
        armedHint:
          `bro: PR #${pr}: coverage unreadable (watch store probe failed) — ` +
          `check it by hand: \`bro act status ${pr}\``,
      });
      continue;
    }
    out.push({
      aspect: 'act',
      block:
        `bro: PR #${pr}: open and uncovered — this session acted on it and nothing owns ` +
        'the continuation. Coverage is one of: ' +
        `\`bro act wait ${pr} --merge --detach\` (watch), ` +
        `a debt bead referencing #${pr} (debt), ` +
        `\`bro act handoff ${pr} --owner <who>\` (handoff)`,
    });
  }
  return out;
}

/** PRs this session took OWNERSHIP of — the `own:#<pr>` detail lines
 *  of its act-arm marker (`<git-common-dir>/bro/hooks/<session>.act`,
 *  written by the post-tool arming in the cli). Bare `#<pr>` lines —
 *  recorded for collision naming and the bus — include read-only
 *  inspection (`act status`, `gh pr view`); per spec bro-1623
 *  inspection creates no ownership, so the sweep reads only the
 *  `own:` lines. No marker or no session id is an empty sweep, never
 *  an error. */
function actedPrs(dir: string, sessionId: string | undefined): number[] {
  if (!sessionId) {
    return [];
  }
  // the writer's exact resolution, not the pinned state root: the arm
  // marker lives under gitCommonDir's bro/hooks even when BRO_STATE_DIR
  // pins other stores elsewhere — a pinned reader would see an empty
  // sweep and skip every acted PR (coderabbit on #1846)
  const common = gitCommonDir(dir, GIT_SYNC_PROBE_TIMEOUT_MS);
  if (common === null) {
    return [];
  }
  // same normalization as the writer (hooks.ts markerPath): invalid
  // chars become '_', they are not stripped — a mismatched filename is
  // an invisible sweep
  const safe = sessionId.replace(/[^\w.-]/g, '_');
  if (safe === '') {
    return [];
  }
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- store paths derive from the git common dir plus an integer PR; dynamic config-root paths are the design, same contract as bro/watches + bro/act-state
    const text = readFileSync(join(common, 'bro', 'hooks', `${safe}.act`), 'utf8');
    const prs = new Set<number>();
    for (const line of text.split('\n').slice(1)) {
      const m = /^own:#(\d{1,7})\s*$/.exec(line.trim());
      if (m) {
        prs.add(Number(m[1]));
      }
    }
    return [...prs];
  } catch {
    return [];
  }
}

/** Pending handoffs surface at session start — the relay's whole
 *  point is that the NEXT session hears the handoff (greptile P1 on
 *  #1846): the record suppresses the coverage hard-block, so without
 *  this line the assignment would be silent on both ends. Owner and
 *  blockers are the payload; stale records never expire on their own,
 *  so this line repeats until someone takes or clears the handoff —
 *  the repetition is the feature, same as the stale-watch report. */
async function handoffLines(dir: string): Promise<string[]> {
  try {
    const out: string[] = [];
    for (const h of listHandoffs(dir)) {
      // a handoff whose PR already landed is finished work, not a
      // pending one — clear it here (self-healing) instead of
      // re-assigning it at every session start (greptile on #1846).
      // Unknown openness fails open as still-pending, per spec. The
      // keyed on the record's own repo — foreign same-numbered PRs
      // share this cache store, and a blind suffix scan would let a
      // merged foreign PR erase a live local handoff (greptile on
      // #1846). Records without a repo never auto-retire — the safe
      // direction. Host-free throughout: hooks never wait on the host.
      // only MERGED is permanent evidence — CLOSED is TTL-bound
      // freshness, and a closed-unmerged PR can reopen; retiring the
      // handoff on it could uncover exactly the PR that comes back
      // (codeant on #1846). An abandoned-closed PR's handoff lingers
      // instead — visible, rare, and the fail-open direction
      if (
        h.repo !== undefined &&
        readCachedTerminalState(dir, { repo: h.repo, pr: h.pr }) === 'MERGED'
      ) {
        clearHandoff(dir, h.pr);
        continue;
      }
      const blockers = h.blockers.length > 0 ? ` — blockers: ${h.blockers.join('; ')}` : '';
      const note = h.note === undefined ? '' : ` (${h.note})`;
      // the takeover advice preserves the surrendering watcher's merge
      // intent — a no-merge handoff is a watch, and defaulting the
      // advice to --merge would land what was only meant to be watched
      const mergeFlags = h.merge === false ? ' --no-merge' : ' --merge';
      out.push(
        `act: PR #${h.pr} handoff pending — owner: ${h.owner}${note}${blockers}. ` +
          `Take it with \`bro act wait ${h.pr}${mergeFlags} --detach\` ` +
          `(then \`bro act handoff ${h.pr} --clear\`) or work the blockers directly`
      );
    }
    return out;
  } catch {
    // passive detection — a broken store must not break session start
    return [];
  }
}

export const actConnector: Connector = {
  name: 'act',
  hooks: () => ({
    async sessionStart(ctx) {
      // watch markers first — local fs only, so a slow gate probe that
      // blows the hook budget can't strand a stale-promise report
      const out: string[] = await watchLines(ctx.dir);
      out.push(...(await handoffLines(ctx.dir)));
      const gate = await gateLine(ctx.dir);
      if (gate) {
        out.push(gate);
      }
      const slot = await mergeSlotLine();
      if (slot) {
        out.push(slot);
      }
      return out;
    },
    async promptSubmit(ctx, prompt) {
      try {
        const t = reviewHost(ctx.dir, loadConfig(ctx.dir).connectors, { quiet: true }).parsePrRef(
          prompt
        );
        const line = t ? await gateLine(ctx.dir, t) : null;
        return line ? [line] : [];
      } catch {
        return [];
      }
    },
    async stopGate(ctx) {
      const out: GateContribution[] = [];
      const p = await prProbe(ctx.dir);
      if (p) {
        const cov = await terminalCoverage(ctx.dir, { repo: p.repo, pr: p.pr });
        const c = branchGateContribution(p, cov);
        if (c !== null) {
          out.push(c);
        }
      }
      out.push(...(await coverageSweepContributions(ctx, p)));
      return out;
    },
  }),
  // mode gating (specs/bro-izpyk.2.md): the act gate is code-plane
  // behavior — review sessions see it too (their mode IS the gate);
  // plan/observe stay passive.
  activeIn: {
    sessionStart: ['code', 'review', 'orchestrate'],
    promptSubmit: ['code', 'review', 'orchestrate'],
    stopGate: ['code', 'review', 'orchestrate'],
  },
};
