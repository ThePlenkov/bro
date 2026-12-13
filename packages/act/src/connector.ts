/**
 * The act connector — the review-gate capability's contribution to the
 * agent lifecycle: the current PR's gate state at session start, a PR
 * URL in a prompt → its gate snapshot, and the stop-gate blocker when
 * the session armed 'act'. All host access goes through the resolved
 * ReviewFacade; this connector owns no vendor calls.
 */
import { loadConfig, reviewHost, type Connector, type PrTarget } from '@broject/core';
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
import { prStateCache } from './state-cache.ts';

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

/** A live watch marker covering `pr` — any mode counts (the agent chose
 *  merge or watch-only deliberately); a dead-pid marker is unwatched by
 *  definition. `null` (store unreadable) is fail-open: a gate must never
 *  fabricate a block on a probe failure. */
async function watchCover(dir: string, pr: number): Promise<boolean> {
  try {
    return (await hasLiveWatchAsync(dir, pr)) ?? true;
  } catch {
    return true;
  }
}

interface PrProbe {
  pr: number;
  url: string;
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
    const state = await fetchPrActState(
      rev,
      { repo: await resolvedRepo(rev), pr: cur.pr },
      {
        ignoreChecks: cfg.act.ignoreChecks,
        checkHistory: checkHistory(dir),
        maxRounds: cfg.act.maxRounds,
        docsPaths: cfg.act.docsPaths,
        docsMaxRounds: cfg.act.docsMaxRounds,
        requireApproval: cfg.act.requireApproval,
        approvers: cfg.act.approvers,
        stateCache: prStateCache(dir, { lockWaitMs: 0 }),
      }
    );
    // The same gate `bro act status` enforces: open threads, pending/failed
    // CI and AI reviewers, SAST findings, unknown mergeability, BEHIND.
    return {
      pr: cur.pr,
      url: cur.url,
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

export const actConnector: Connector = {
  name: 'act',
  hooks: () => ({
    async sessionStart(ctx) {
      // watch markers first — local fs only, so a slow gate probe that
      // blows the hook budget can't strand a stale-promise report
      const out: string[] = await watchLines(ctx.dir);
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
      const p = await prProbe(ctx.dir);
      if (!p) {
        return [];
      }
      const watched = await watchCover(ctx.dir, p.pr);
      const head = `bro: PR [#${p.pr}](${p.url})`;
      if (!p.gate.ok) {
        const line = `${head}: ${p.gate.blockers.join('; ')}`;
        const watchNote = watched ? 'live act watch' : 'no live act watch';
        return [
          {
            aspect: 'act',
            block:
              `${line} (${watchNote}) — ` +
              'two policies, never one: review threads — fix inline or defer ' +
              'to a debt bead (reply + resolve), and past the round cap ' +
              '(act.maxRounds — tighter on docs-only PRs) only defer counts. ' +
              'The cap governs THREADS ONLY: a failing check is never covered ' +
              'by it and stays work until green — and never explain a red ' +
              'check away without running the local oracle at least once ' +
              '(cs check / Sonar public API / Codacy annotations via gh). ' +
              'List with `bro act threads`; recheck `bro act status`',
            passive: `${line} (${watchNote}; current branch — this session did not touch it)`,
          },
        ];
      }
      if (watched) {
        return [];
      }
      // green gate is not "done" — a pushed PR ends the turn only while
      // somebody keeps polling it. A turn-bound `act wait` dies with the
      // turn (bro-97lk): the block points at the self-detaching form
      // (bro-b16er).
      const line = `${head}: gate OK but no live act watch`;
      return [
        {
          aspect: 'act',
          block:
            `${line} — arm one: \`bro act wait ${p.pr} --merge --cleanup --detach\` ` +
            '(a watcher in a turn-bound shell dies with the turn); or state ' +
            'the exact open state and stop again',
          passive: `${line} (current branch — this session did not touch it)`,
        },
      ];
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
