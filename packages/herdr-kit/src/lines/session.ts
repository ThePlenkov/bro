/**
 * lines/session — the `bro: session` pane's lifecycle core (spec
 * bro-nwl5g → bro-l8wqu). Resolved target in, output lines out, LED
 * through the client envelope. Feed order: events archive (the acp
 * lane's live wire) → acp session/load attach → native log tail →
 * nothing. Readonly by construction.
 */
import { type FSWatcher, mkdirSync, readFileSync, statSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  type ArchiveRow,
  completePart,
  eventsFile,
  fmtWhen,
  PERMISSION_FALLBACK,
  parseArchiveRows,
  readTailPart,
  rowVerdict,
  tailArchive,
  tailWindow,
  utf8End,
} from '@broject/acp-session';
import { gitCommonDir, type ProviderEntry, stateCommonDir } from '@broject/core';
import type {
  AcpRenderer as AcpRendererT,
  AcpSessionViewResult,
  AcpSessionViewSpec,
  SessionUpdateLike,
} from '@broject/providers';
import {
  type AgentEntry,
  agentEntry,
  displayAgentOf,
  logStem,
  type PaneLed,
  release as paneRelease,
  report as paneReport,
  plain,
  registryHomeOf,
  SESSION_IDENTITY,
  workerLedState,
} from '../client/index.ts';
import {
  type AttachState,
  parseFleetState,
  resolveTarget,
  type SessionSpec,
  type SessionTarget,
  sessionAgentOf,
  targetKey,
  type ViewVerdict,
  viewVerdict,
} from '../fleet/index.ts';

/** Everything one live pane needs — resolved by the caller (argv/env
 *  checks live outside the kit). `events`/`agent` are the direct
 *  archive binding — present, they resolve the target themselves and
 *  the fleet doc is never read (a native worker's journal the doc
 *  never names still renders). */
export interface SessionPaneCtx {
  worktree: string;
  pane: string;
  statePath: string;
  once: boolean;
  events?: string;
  agent?: string;
}

// --- the view -------------------------------------------------------------------

interface Attach extends AttachState {
  /** The target key this attach serves — a refresh with the same key
   *  never re-arms. */
  key: string;
  ac?: AbortController;
  watcher?: FSWatcher;
  /** The log tail's path + read offset — appends render from here. */
  logPath?: string;
  logOffset?: number;
  /** Bytes after the last newline, held until the log completes. */
  logRemainder?: string;
  /** The events tail's path + read offset — archive rows parse from
   *  here; shares the watcher/log pump plumbing. */
  eventsPath?: string;
  eventsOffset?: number;
  /** One-shot: resolves when the acp handshake reports (attached or
   *  failed) — `--once` waits on it instead of the open attach. */
  handshake: Promise<unknown>;
  markHandshake: (v: unknown) => void;
}

function readRaw(path: string): string | undefined {
  try {
    // nosemgrep: AIK_ts_generic_path_traversal -- operator/repo-scoped local CLI path; see SECURITY.md trust boundaries
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** Render + config seams — `out` feeds a capture in tests (default
 *  stdout); `providers` is the config read the cli wires (the kit
 *  never touches plugin config itself). */
export interface SessionPaneDeps {
  out?: (line: string) => void;
  providers: () => Record<string, ProviderEntry>;
}

/** One bound session pane's lifecycle — resolve the target, attach or
 *  tail, ride file moves, release on exit. The caller has already
 *  resolved ctx (worktree/pane/statePath/once) from argv + env. */
export async function runSessionPane(ctx: SessionPaneCtx, deps: SessionPaneDeps): Promise<void> {
  mkdirSync(dirname(ctx.statePath), { recursive: true });

  const out =
    deps.out ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`);
    });
  /** A dim status/banner line — always plain()'d: banners, notes and
   *  stderr mirrors carry provider-controlled text. */
  const dim = (line: string): void => {
    out(`\u001b[2m${plain(line)}\u001b[0m`);
  };
  // lazy — the SDK+providers import only pays when an acp target
  // resolves; a log-tail pane never loads the protocol stack
  let renderer: AcpRendererT | undefined;
  const providers = (): Record<string, ProviderEntry> => {
    try {
      return deps.providers();
    } catch {
      return {};
    }
  };

  let cur: Attach | undefined;
  const detach = (): void => {
    cur?.ac?.abort();
    cur?.watcher?.close();
    renderer?.reset();
    cur = undefined;
  };
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    detach();
    paneRelease(ctx.pane, SESSION_IDENTITY);
  };
  process.on('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => process.exit(0));
  }

  let lastReport = '';
  const report = (t: SessionTarget | undefined, v: ViewVerdict): void => {
    const mark = `${v.led.state}|${v.mode}`;
    if (mark === lastReport) return;
    lastReport = mark;
    paneReport(ctx.pane, sessionAgentOf(t), v.led, v.mode, SESSION_IDENTITY);
  };

  /** One pump of the log tail — render whatever appended since the
   *  last read. Shared by the fs.watch handler and the refresh poll. */
  const pumpLog = (a: Attach, complete = false): void => {
    if (a.logPath === undefined) return;
    // An unreadable log must not later be treated as a fresh stream: doing
    // so would replay its entire head when permissions or the file return.
    // Resume at the current EOF instead, while the degraded note remains
    // visible to the operator.
    if (a.logOffset === -1) {
      try {
        a.logOffset = statSync(a.logPath).size;
      } catch {
        return;
      }
    }
    const more = readTailPart(a.logPath, a.logOffset ?? 0, utf8End);
    if (more === undefined) return;
    if (more.end === 0) {
      a.logOffset = more.offset;
      if (complete && a.logRemainder !== undefined && a.logRemainder !== '') {
        out(plain(a.logRemainder));
        a.logRemainder = '';
      }
      return;
    }
    a.logOffset = more.offset;
    const text = `${a.logRemainder ?? ''}${more.buf.subarray(0, more.end).toString('utf8')}`;
    const lines = text.split('\n');
    a.logRemainder = lines.pop() ?? '';
    for (const line of lines) {
      if (line !== '') out(plain(line));
    }
    if (complete && a.logRemainder !== '') {
      out(plain(a.logRemainder));
      a.logRemainder = '';
    }
  };

  /** The fallback leg — print the log's tail, then ride appends. An
   *  unreadable log still records the path: the file may appear. */
  const tailLog = (a: Attach, path: string): void => {
    a.mode = 'log';
    a.logPath = path;
    const window = tailWindow(path);
    if (window === undefined) {
      a.logOffset = -1;
      dim(`── log tail ${path} — unreadable ──`);
      return;
    }
    a.logOffset = window.offset;
    const lines = window.text.split('\n');
    a.logRemainder = lines.pop() ?? '';
    for (const line of lines) {
      if (line !== '') out(plain(line));
    }
    try {
      a.watcher = watch(path, () => pumpLog(a));
    } catch {
      // a vanished log just stays put — the refresh poll still rides
    }
  };

  /** The archive's own LED — last row wins; the worker verdict is the
   *  floor only for 'blocked'. A verdict move re-reports, so a stop
   *  mid-poll doesn't wait on the next refresh. */
  const setRowLed = (
    a: Attach,
    led: PaneLed,
    mode: string,
    since: string | undefined,
    t: SessionTarget
  ): void => {
    const before = viewVerdict(t, a);
    a.rowLed = led;
    a.rowMode = mode;
    a.rowSince = since;
    const after = viewVerdict(t, a);
    if (`${before.led.state}|${before.mode}` !== `${after.led.state}|${after.mode}`) {
      lastReport = '';
      report(t, after);
    }
  };

  /** One parsed archive row — update rows feed the renderer verbatim;
   *  turn rows print the boundary; permission rows print the ask. The
   *  LED mapping is the shared verdict — the pane stays readonly:
   *  rows render, nothing answers back. */
  const eventRow = /* NOSONAR typescript:S3776 */ (
    a: Attach,
    row: ArchiveRow,
    t: SessionTarget
  ): void => /* NOSONAR typescript:S3776 */ {
    switch (row.kind) {
      case 'update':
        if (row.update !== undefined) renderer?.update(row.update);
        break;
      case 'turn':
        if (row.phase === 'stop') {
          if (row.error !== undefined && row.error !== '') {
            dim(`── turn failed — ${row.error} ──`);
          } else {
            dim(
              `── turn complete${row.stopReason !== undefined && row.stopReason !== '' ? ` (${row.stopReason})` : ''} ──`
            );
          }
        }
        break;
      case 'permission': {
        const what = row.title ?? PERMISSION_FALLBACK;
        const verdict = row.verdict ?? 'denied';
        dim(
          `── ⚠ permission ‹${what}› — ${verdict} (headless driver; open a terminal in this workspace to handle interactively) ──`
        );
        break;
      }
      default:
        return;
    }
    const v = rowVerdict(row);
    if (v !== undefined) {
      setRowLed(a, v.led, v.mode, v.since, t);
    }
  };

  /** One pump of the events archive — parse whatever appended since
   *  the last read. Shared by the fs.watch handler and the refresh
   *  poll; a torn tail row (still being written) is dropped — the
   *  next complete read picks it up. */
  const pumpEvents = (a: Attach, t: SessionTarget): void => {
    if (a.eventsPath === undefined) return;
    const more = readTailPart(a.eventsPath, a.eventsOffset ?? 0, completePart);
    if (more === undefined) return;
    if (more.end === 0) {
      // nothing complete to consume — either a torn tail row still
      // being written (offset already sits on a line boundary, the
      // min is a no-op) or the archive self-capped under us and the
      // saved offset now points past the new EOF: resync so the rows
      // appended after the cap reach the pane instead of being
      // skipped forever (spec bro-9ti7h; pumpLog's own posture)
      a.eventsOffset = more.offset;
      return;
    }
    a.eventsOffset = more.offset;
    for (const row of parseArchiveRows(more.buf.subarray(0, more.end).toString('utf8'))) {
      eventRow(a, row, t);
    }
  };

  /** The acp lane's leg — replay the archive's tail, then ride
   *  appends; rows render through AcpRenderer like the live wire. */
  const tailEvents = (a: Attach, t: SessionTarget, path: string): void => {
    a.mode = 'events';
    a.eventsPath = path;
    const tail = tailArchive(path);
    if (tail === undefined) {
      dim(`── session events ${path} — unreadable; waiting for the worker ──`);
      return;
    }
    a.eventsOffset = tail.offset;
    for (const row of tail.rows) {
      eventRow(a, row, t);
    }
    try {
      a.watcher = watch(path, () => pumpEvents(a, t));
    } catch {
      // a vanished archive just stays put — the refresh poll still rides
    }
  };

  /** The acp leg's verdict landing — fallback to the log (or a bare
   *  reason line) plus a re-report, since the attach's posture moved
   *  even when the target key didn't. `reason === undefined` means the
   *  attach ended cleanly after being live: the renderer prints the
   *  close marker, no fallback. */
  const acpDone = (a: Attach, t: SessionTarget, reason: string, attached: boolean): void => {
    a.acp = 'ended';
    if (!attached) {
      if (t.log !== undefined) {
        dim(`── ${reason} — tailing the native log ──`);
        tailLog(a, t.log);
      } else {
        dim(`── ${reason} ──`);
      }
    } else {
      renderer?.closed(reason);
    }
    lastReport = '';
    report(t, viewVerdict(t, a));
  };

  /** The spawned leg — import, spec, run. Split from `arm` so the
   *  dispatch stays a flat read; a stale generation checks `cur`. */
  const acpAttach = async (
    a: Attach,
    session: SessionSpec,
    t: SessionTarget,
    signal: AbortSignal
  ): Promise<AcpSessionViewResult | undefined> => {
    const { AcpRenderer, runAcpSessionView } = await import('@broject/providers');
    if (cur !== a) return undefined;
    renderer ??= new AcpRenderer(out);
    const r = renderer;
    const spec: AcpSessionViewSpec = {
      command: session.command,
      sessionId: session.id,
      cwd: ctx.worktree,
      ...(session.provider !== undefined ? { provider: session.provider } : {}),
      update: u => r.update(u as SessionUpdateLike),
      note: dim,
      err: text => {
        for (const line of text.split('\n')) {
          if (line.trim() !== '') dim(`‹stderr› ${line.slice(0, 200)}`);
        }
      },
      permission: pctx => ({ outcome: r.permission(pctx.params, 'none') }),
      attached: () => {
        if (cur === a) {
          a.acp = 'live';
          a.markHandshake('live');
          // 'attaching' → 'session/load' without waiting on the poll
          lastReport = '';
          report(t, viewVerdict(t, a));
        }
      },
      signal,
    };
    return runAcpSessionView(spec);
  };

  /** The generation's header line — driver name (agent → provider),
   *  the session id when an attach is coming, and the worktree's
   *  title or basename. */
  const banner = (t: SessionTarget): void => {
    const who = t.agent ?? t.session?.provider ?? 'session';
    const what = t.session !== undefined ? `${who} · ${t.session.id}` : who;
    const title = t.title === undefined || t.title === '' ? basename(ctx.worktree) : t.title;
    out(`── ${plain(what)} · ${plain(title)} ──`);
  };

  /** The attach resolved — a clean end after live, or a refusal that
   *  falls back. A superseded generation reports nothing. */
  const acpSettled = (
    a: Attach,
    t: SessionTarget,
    result: AcpSessionViewResult | undefined
  ): void => {
    a.markHandshake(result);
    if (cur !== a || result === undefined) return;
    acpDone(a, t, result.reason, result.attached);
  };

  /** The leg threw — a failed module import or a thrown spawn lands
   *  here, the same fallback as a wire refusal. */
  const acpErrored = (a: Attach, t: SessionTarget, err: unknown): void => {
    a.markHandshake(err);
    if (cur !== a) return;
    acpDone(a, t, err instanceof Error ? err.message : String(err), false);
  };

  /** The events lane's attach leg — the renderer import is lazy,
   *  rows stay on disk so the async gap loses nothing. */
  const armEvents = async (a: Attach, t: SessionTarget, events: string): Promise<void> => {
    const { AcpRenderer } = await import('@broject/providers');
    if (cur !== a) return;
    renderer ??= new AcpRenderer(out);
    tailEvents(a, t, events);
    a.markHandshake('events');
  };

  /** A failed events leg — tail the native log when the doc has one,
   *  a bare note otherwise; the same fallback as a wire refusal. */
  const armEventsFailed = (a: Attach, t: SessionTarget, err: unknown): void => {
    a.markHandshake(err);
    if (cur !== a) return;
    dim(
      `── events feed failed (${err instanceof Error ? err.message : String(err)}) — ${
        t.log !== undefined ? 'tailing the native log' : 'no fallback stream'
      } ──`
    );
    if (t.log !== undefined) tailLog(a, t.log);
    lastReport = '';
    report(t, viewVerdict(t, a));
  };

  /** No acp target resolved — the log carries the conversation when
   *  the doc records one, a bare note otherwise. */
  const armFallback = (a: Attach, t: SessionTarget): void => {
    if (t.log !== undefined) {
      dim('── no acp session resolved — tailing the native log ──');
      tailLog(a, t.log);
    } else {
      dim('── no session recorded for this worktree ──');
    }
    a.markHandshake(null);
  };

  /** One attach generation — identity-checked so a stale handshake
   *  or a re-resolve mid-flight can't double-render into the pane. */
  const arm = (t: SessionTarget): void => {
    detach();
    let markHandshake!: (v: unknown) => void;
    const handshake = new Promise<unknown>(r => {
      markHandshake = r;
    });
    const a: Attach = {
      key: targetKey(t),
      mode: 'none',
      acp: 'none',
      handshake,
      markHandshake,
    };
    cur = a;
    banner(t);
    if (t.events !== undefined) {
      // the acp lane's leg — the renderer import is lazy like the
      // attach leg's; rows stay on disk so the async gap loses nothing
      a.mode = 'events';
      void armEvents(a, t, t.events).catch((err: unknown) => armEventsFailed(a, t, err));
      return;
    }
    if (t.session === undefined) {
      armFallback(a, t);
      return;
    }
    a.mode = 'acp';
    a.acp = 'connecting';
    const ac = new AbortController();
    a.ac = ac;
    const session = t.session;
    acpAttach(a, session, t, ac.signal).then(
      result => acpSettled(a, t, result),
      (err: unknown) => acpErrored(a, t, err)
    );
  };

  /** `bro: status` folds in — the projector's status string prints as
   *  a dim transition line whenever it changes (spec bro-l8wqu). */
  let lastStatus = '';
  const foldStatus = (t: SessionTarget | undefined): void => {
    if (t === undefined || t.status === lastStatus) return;
    lastStatus = t.status;
    if (t.status !== '') dim(`── ${t.status} ──`);
  };

  // the direct archive binding — `--events`/`--agent` resolve the
  // target themselves, the fleet doc is never consulted. The worker
  // floor re-probes registry + journal on EVERY refresh: a crash
  // mid-turn must read 'blocked' and a silent-for-days journal
  // 'idle', not a working lie frozen at arm time.
  const bound = ctx.events !== undefined || ctx.agent !== undefined;
  // the registry homes, in authority order: the bound journal's own
  // <git-common>/bro/agents location first, then the worktree's real
  // common dir, the bare worktree last — a '.' worktree (the
  // worktree-less live view) must not blind the worker floor: a later
  // home only answers what an earlier one missed, so an unrelated
  // checkout's common can never override the bound journal's home.
  // The real common stays in the chain because agents.json lives on
  // it — the spawn-side registry writers don't resolve the state pin,
  // so a BRO_STATE_DIR-pinned journal derives the PIN as its home and
  // every registry read there comes back empty.
  const registryHomes = [
    ...new Set(
      [
        ctx.events !== undefined ? registryHomeOf(ctx.events) : undefined,
        gitCommonDir(ctx.worktree),
        ctx.worktree,
      ].filter((h): h is string => h !== undefined && h !== null)
    ),
  ];
  // the archive root: the .events.jsonl writers resolve stateCommonDir,
  // so a BRO_STATE_DIR-pinned worker's journal lives under the pin —
  // derive the read side identically or a pinned rig's pane goes blind
  const eventsBase =
    (ctx.events !== undefined ? registryHomeOf(ctx.events) : undefined) ??
    stateCommonDir(ctx.worktree) ??
    ctx.worktree;
  /** The bound worker's registry entry — `--agent` first; a
   *  journal-only bind (`--events` alone) still names its worker by
   *  the file's own stem, or a provable crash reads 'unknown'. */
  const entryOf = (): AgentEntry | undefined =>
    agentEntry(
      registryHomes,
      ctx.agent ??
        (ctx.events !== undefined
          ? basename(ctx.events).replace(/\.events\.jsonl$/, '')
          : undefined)
    );
  /** The bound journal path — `--agent` may carry a registry KEY
   *  (`bro-2bv6q`) while the journal sits on the archive stem
   *  (`native-<hash>.events.jsonl`), so resolve through the matched
   *  entry's log. Probed per call: a late-arriving registry record
   *  heals the path on the next refresh. */
  const eventsPathOf = (): string | undefined => {
    if (ctx.events !== undefined) return ctx.events;
    if (ctx.agent === undefined) return undefined;
    return eventsFile(eventsBase, logStem(entryOf()) ?? ctx.agent);
  };
  /** The worker floor's timestamped reason per state — a blocked
   *  worker reports WHEN it exited (the journal's last write), an
   *  idle one when it went quiet; working/unknown carry none. */
  const FLOOR_WHEN: Record<string, string> = { blocked: 'exited', idle: 'quiet since' };
  const workerLedOf = (): PaneLed => {
    const eventsPath = eventsPathOf();
    const state = workerLedState(entryOf(), eventsPath);
    const verb = FLOOR_WHEN[state];
    if (verb === undefined || eventsPath === undefined) return { state };
    try {
      return { state, message: `${verb} ${fmtWhen(statSync(eventsPath).mtimeMs)}` };
    } catch {
      return { state };
    }
  };
  const directTarget = (): SessionTarget | undefined => {
    if (!bound) return undefined;
    const eventsPath = eventsPathOf();
    const entry = entryOf();
    return {
      worktree: ctx.worktree,
      status: 'live',
      workerLed: workerLedOf(),
      ...(eventsPath !== undefined ? { events: eventsPath } : {}),
      // the display agent is the true provider name — the same label
      // the OpenTUI path resolves — never the registry run key
      ...(ctx.agent !== undefined
        ? { agent: displayAgentOf(registryHomes, ctx.agent) ?? ctx.agent, slug: ctx.agent }
        : {}),
      // the native log rides along — an events-render failure tails
      // it instead of ending on a bare note
      ...(typeof entry?.log === 'string' ? { log: entry.log } : {}),
    };
  };

  /** One refresh — file parse → target resolve → report + attach
   *  moves only when the resolution actually changed. A bound pane
   *  skips the doc read entirely but still re-probes the worker
   *  floor — directTarget() rebuilds it, pid and journal fresh. */
  const refresh = (): void => {
    const t =
      directTarget() ??
      (() => {
        const raw = readRaw(ctx.statePath);
        return resolveTarget(
          raw === undefined ? undefined : parseFleetState(raw),
          ctx.worktree,
          providers()
        );
      })();
    foldStatus(t);
    const key = targetKey(t);
    if (cur === undefined || key !== cur.key) {
      if (cur?.mode === 'log') pumpLog(cur, true);
      if (t !== undefined) {
        arm(t);
      } else {
        detach();
        dim('── waiting for the daemon projector ──');
      }
    }
    // tailed streams can grow without a state-file move — pump every poll
    if (cur !== undefined && t !== undefined) {
      pumpLog(cur);
      if (cur.mode === 'log' && t.workerLed.state === 'blocked') pumpLog(cur, true);
      pumpEvents(cur, t);
    }
    // Report after consuming the archive so a refresh cannot publish the
    // worker floor over a terminal row that was already on disk.
    report(t, viewVerdict(t, cur ?? { mode: 'none', acp: 'none' }));
  };

  refresh();
  if (ctx.once) {
    // --once drains one resolution: every leg gets a bounded
    // handshake window (an acp attach's replay lands inside it — a
    // cold provider spawn alone can burn most of it; the events
    // leg's lazy renderer import resolves the same latch), then a
    // beat for late updates, then detaches
    if (cur !== undefined) {
      await Promise.race([cur.handshake, sleep(20_000)]);
      await sleep(300);
      if (cur.mode === 'log') pumpLog(cur, true);
      // Re-evaluate after the bounded drain so the final report reflects
      // the archive's terminal row rather than the initial worker floor.
      refresh();
    }
    detach();
    renderer?.end();
    release();
    return;
  }

  try {
    watch(dirname(ctx.statePath), (_e, name) => {
      if (name === basename(ctx.statePath)) refresh();
    });
  } catch {
    // the dir vanishes only with the whole repo — the poll still rides
  }
  setInterval(refresh, 30_000);
  await new Promise(() => {});
}
