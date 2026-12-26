// bro-adapter — ownership sentinel for `bro plugins` (isBroAdapter); do not remove
/** @jsxImportSource @opentui/solid */
/**
 * bro — OpenCode V2 TUI plugin (`tui.tsx`), the terminal half of the
 * integration. It is the TUI part of the SAME package as the server part
 * and the RPC contract — opencode only loads a TUI part for a package
 * that also has a server, so a loose file cannot work.
 *
 *   sidebar.content     the bro board — in-work beads, ready set, fleet
 *                       load, watch heartbeat; refreshed over RPC
 *   session.panel       the board as a full panel, opened from a command
 *   `/bro [args]`       slash + palette command → `bro <args>` → toast
 *   attention           an RPC `attention` event → toast + a sound
 *
 * The board comes from the server part over the `bro` RPC contract — the
 * TUI never spawns bro itself, so the sidebar and the model tools can
 * never disagree about the board.
 *
 * Host-provided imports (`@opencode/plugin`, `solid-js`, `@opentui/*`)
 * resolve against opencode's own modules — the artifact needs no
 * node_modules beside it. Every call is optional-chained and fail-quiet:
 * a missing server degrades to "no board", never a crash.
 */
import { Plugin } from '@opencode/plugin/tui';
import { createSignal, For, Show } from 'solid-js';
import { Bro, type BroBead, type BroBoard, boardHasContent } from './rpc.ts';

type Theme = Plugin.Context['theme'];

/** The board as the TUI holds it — the RPC shape, plus the moment it
 *  was read (the widget shows "watched Ns ago"). */
interface BoardView extends BroBoard {
  /** Epoch ms of the read that produced this snapshot. */
  readAt: number;
  /** The opencode location this snapshot was fetched for. */
  locationDirectory: string;
}

/** Refresh cadence — the board is a local read on the server side. */
const POLL_MS = 15_000;
const LOCATION_POLL_MS = 1_000;

/** Retry ladder for the first read — the server half registers its RPC
 *  while the host finishes loading the plugin, and a TUI that starts
 *  first would otherwise wait a whole poll interval for the board. */
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000];

interface MillisecondsValue {
  milliseconds?: number;
}

interface TextClip {
  text: string;
  max?: number;
}

interface IdValue {
  id: string;
}

interface ArgsInput {
  input: string;
}

interface BoardRenderProps {
  board: () => BoardView | null;
  theme: Theme;
}

function ageStr({ milliseconds }: MillisecondsValue): string {
  if (milliseconds === undefined) return '?';
  const s = Math.round(milliseconds / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  return `${Math.round(m / 60)}h`;
}

/** Coarse creation-age label for backlog rows. Clock skew reads as fresh,
 *  never as a negative age. */
export function formatBeadAge(createdAt: number | undefined, now: number): string | undefined {
  if (createdAt === undefined || !Number.isFinite(createdAt)) return undefined;
  const ageMs = Math.max(0, now - createdAt);
  if (ageMs < 5 * 60_000) return 'just now';
  if (ageMs < 48 * 60 * 60_000) return `${Math.max(1, Math.round(ageMs / (60 * 60_000)))}h`;
  if (ageMs < 30 * 24 * 60 * 60_000) {
    return `${Math.max(1, Math.round(ageMs / (24 * 60 * 60_000)))}d`;
  }
  return new Date(createdAt).toISOString().slice(0, 10);
}

/** Compact metadata prefix shown before a bead title (`P1 · 3d`). */
export function beadMetadata(
  bead: Pick<BroBead, 'priority' | 'createdAt'>,
  now = Date.now()
): string {
  const bits: string[] = [];
  if (bead.priority !== undefined && Number.isInteger(bead.priority)) {
    bits.push(`P${bead.priority}`);
  }
  const age = formatBeadAge(bead.createdAt, now);
  if (age !== undefined) bits.push(age);
  return bits.join(' · ');
}

function fmtDuration({ milliseconds }: MillisecondsValue): string {
  if (milliseconds === undefined || milliseconds <= 0) return '?';
  const s = Math.floor(milliseconds / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

function shortId({ id }: IdValue): string {
  return id.startsWith('bro-') ? id.slice(4) : id;
}

function clip({ text, max = 3_000 }: TextClip): string {
  return text.length > max ? `${text.slice(0, max)}\n…` : text;
}

/** `/bro` arguments — whitespace-split with "…"/'…' holding a multiword
 *  value together. Unmatched quotes degrade to the plain token. */
function splitArgs({ input }: ArgsInput): string[] {
  const args: string[] = [];
  for (const m of input.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const [doubleQuoted, singleQuoted, bare] = m.slice(1);
    args.push(doubleQuoted || singleQuoted || bare || m[0]);
  }
  return args;
}

/* board rendering                                                       */
/* -------------------------------------------------------------------- */

function InWorkItem(props: { b: BroBead; board: () => BoardView | null; theme: Theme }) {
  const cur = props.board();
  if (cur === null) return null;
  const theme = props.theme;
  const b = props.b;
  const pr = cur.act;
  return (
    <box flexDirection="column" marginBottom={1}>
      <text wrapMode="none" truncate>
        <span style={{ fg: theme.text.feedback.info.base }}>●</span> <b>{shortId({ id: b.id })}</b>{' '}
        <span style={{ fg: theme.text.muted }}>
          <Show when={beadMetadata(b) !== ''}>
            <span style={{ fg: theme.text.feedback.info.base }}>{beadMetadata(b)} — </span>
          </Show>
          {b.title.length > 40 ? `${b.title.slice(0, 40)}…` : b.title}
        </span>
      </text>
      <box flexDirection="row" gap={1} paddingLeft={2}>
        <Show when={pr}>
          {currentPr => (
            <text fg={theme.text.feedback.info.base}>
              <u>#{currentPr().pr}</u>
            </text>
          )}
        </Show>
      </box>
    </box>
  );
}

function InWorkSection(props: BoardRenderProps) {
  const board = props.board;
  return (
    <Show when={(board()?.inWork.length ?? 0) > 0}>
      <text fg={props.theme.text.muted}>in work</text>
      <For each={board()?.inWork.slice(0, 6) ?? []}>
        {b => <InWorkItem b={b} board={board} theme={props.theme} />}
      </For>
    </Show>
  );
}

function ReadyRow(props: { b: BroBead; theme: Theme }) {
  const theme = props.theme;
  const title = props.b.title.length > 40 ? `${props.b.title.slice(0, 40)}…` : props.b.title;
  const meta = beadMetadata(props.b);
  return (
    <box flexDirection="row" gap={1} minWidth={0}>
      <text flexShrink={0} style={{ fg: theme.text.muted }}>
        ○
      </text>
      <text fg={theme.text.muted} wrapMode="none" truncate flexGrow={1} flexShrink={1} minWidth={0}>
        <b>{shortId({ id: props.b.id })}</b>{' '}
        <Show when={meta !== ''}>
          <span style={{ fg: theme.text.feedback.info.base }}>{meta} — </span>
        </Show>
        {title}
      </text>
    </box>
  );
}

function ReadySection(props: BoardRenderProps) {
  const board = props.board;
  return (
    <Show when={(board()?.readyTotal ?? 0) > 0}>
      <text fg={props.theme.text.muted}>ready ({board()?.readyTotal})</text>
      <For each={board()?.ready.slice(0, 5) ?? []}>
        {b => <ReadyRow b={b} theme={props.theme} />}
      </For>
    </Show>
  );
}

function FleetSection(props: BoardRenderProps) {
  const board = props.board;
  const theme = props.theme;
  const live = () => (board()?.agents ?? []).filter(a => a.state === 'running');
  const running = () => (board()?.runs ?? []).filter(r => r.state === 'running');
  return (
    <Show when={live().length > 0 || running().length > 0}>
      <text fg={theme.text.muted}>
        fleet {live().length}
        <Show when={(board()?.fleetMax ?? 0) > 0}>/{board()?.fleetMax}</Show>
        <Show when={running().length > 0}> · loop ×{running().length}</Show>
      </text>
      <For each={live().slice(0, 3)}>
        {a => (
          <text fg={theme.text.muted} wrapMode="none" truncate>
            {'  '}
            <span style={{ fg: theme.text.feedback.success.base }}>●</span> {a.id}
          </text>
        )}
      </For>
    </Show>
  );
}

function WatchSection(props: BoardRenderProps) {
  const board = props.board;
  const theme = props.theme;
  return (
    <Show when={board()?.watch}>
      {w => (
        <text fg={w().attention > 0 ? theme.text.feedback.warning.base : theme.text.muted}>
          watch {ageStr({ milliseconds: w().ageMs })} ago
          <Show when={w().attention > 0}> · {w().attention} attention</Show>
        </text>
      )}
    </Show>
  );
}

function BoardBody(props: BoardRenderProps) {
  const board = props.board;
  const theme = props.theme;
  return (
    <>
      <InWorkSection board={board} theme={theme} />
      <ReadySection board={board} theme={theme} />
      <FleetSection board={board} theme={theme} />
      <WatchSection board={board} theme={theme} />
      <Show when={(board()?.dirty ?? 0) > 0}>
        <text fg={theme.text.feedback.warning.base}>dirty ×{board()?.dirty}</text>
      </Show>
    </>
  );
}

interface BoardWidgetProps {
  context: Plugin.Context;
  board: () => BoardView | null;
}

interface BoardWidgetHeaderProps extends BoardRenderProps {
  open: boolean;
  onToggle: () => void;
}

function BoardWidgetHeader(props: BoardWidgetHeaderProps) {
  const current = props.board();
  return (
    <box flexDirection="row" gap={1} onMouseDown={props.onToggle}>
      <text fg={props.theme.text.base}>{props.open ? '▼' : '▶'}</text>
      <text fg={props.theme.text.base}>
        <b>bro</b>
        <Show when={!props.open && current !== null}>
          <span style={{ fg: props.theme.text.muted }}>
            {' '}
            ({current?.inWork.length} in work, {current?.readyTotal} ready
            {current?.watch ? `, ${current.watch.attention} attention` : ''})
          </span>
        </Show>
      </text>
    </box>
  );
}

/** The collapsible board — the sidebar widget. */
function currentLocationBoard(props: BoardWidgetProps): BoardView | null {
  const current = props.board();
  if (current === null) return null;
  return current.locationDirectory === contextDirectory({ context: props.context })
    ? current
    : null;
}

function BroBoardWidget(props: BoardWidgetProps) {
  const theme = props.context.theme;
  const [view, updateView] = props.context.storage.store('bro.view', {
    initial: { open: true },
  });
  const board = () => currentLocationBoard(props);
  const hasContent = (): boolean => {
    const current = board();
    return current !== null && boardHasContent(current);
  };
  return (
    <Show when={hasContent()}>
      <box flexDirection="column">
        <BoardWidgetHeader
          board={board}
          theme={theme}
          open={view.open}
          onToggle={() => {
            void updateView(draft => {
              draft.open = !draft.open;
            }).catch(() => {});
          }}
        />
        <Show when={view.open}>
          <BoardBody board={board} theme={theme} />
        </Show>
      </box>
    </Show>
  );
}

/** The session panel — the same board, full width, with a header. */
function BroBoardPanel(props: { context: Plugin.Context; board: () => BoardView | null }) {
  const theme = props.context.theme;
  const board = () => currentLocationBoard(props);
  const hasContent = (): boolean => {
    const current = board();
    return current !== null && boardHasContent(current);
  };
  return (
    <box flexDirection="column" paddingLeft={1}>
      <text fg={theme.text.base}>
        <b>bro board</b>
        <Show when={board()?.branch}>
          {branch => <span style={{ fg: theme.text.muted }}> · {branch()}</span>}
        </Show>
      </text>
      <Show
        when={hasContent()}
        fallback={<text fg={theme.text.muted}>nothing in work — the rig is idle</text>}
      >
        <BoardBody board={board} theme={theme} />
      </Show>
    </box>
  );
}

/* plugin runtime                                                      */
/* -------------------------------------------------------------------- */

interface ContextValue {
  context: Plugin.Context;
}

/** The host-synced location. Absent means the host has not resolved one
 *  yet — never a license to read the server default project. */
function contextDirectory({ context }: ContextValue): string | undefined {
  const directory = context.location?.directory;
  return typeof directory === 'string' && directory !== '' ? directory : undefined;
}

function eventDirectory(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const location = (event as { location?: unknown }).location;
  if (typeof location !== 'object' || location === null) return undefined;
  const directory = (location as { directory?: unknown }).directory;
  return typeof directory === 'string' ? directory : undefined;
}

function matchesContextLocation({ context, event }: ContextValue & { event: unknown }): boolean {
  const directory = contextDirectory({ context });
  return directory !== undefined && eventDirectory(event) === directory;
}

interface BoardFeed {
  board: () => BoardView | null;
  directory: () => string | undefined;
  read: (directory: string) => Promise<unknown>;
  refresh: (targetDirectory?: string) => Promise<void>;
  stop: () => void;
}

/* rpc readiness — bro-oa7                                              */
/* -------------------------------------------------------------------- */

/** The server plugin's load state read off the host's plugin list.
 *  Shape from the host schema: entries carry `id` and a tagged
 *  `state` — `{status:'active'} | {status:'failed', error}` — and a
 *  plugin still loading is simply ABSENT from the list. Detection is
 *  deliberately strict: bro's entry is the one with `id === 'bro'`;
 *  anything unparseable is 'unknown', never a false proof of absence. */
export function broServerPluginState(
  listResponse: unknown
): 'active' | 'failed' | 'absent' | 'unknown' {
  const resp = objectRecord(listResponse);
  if (!Array.isArray(resp.data)) return 'unknown';
  for (const entry of resp.data) {
    const e = objectRecord(entry);
    if (e.id !== 'bro') continue;
    const state = objectRecord(e.state);
    if (state.status === 'active') return 'active';
    if (state.status === 'failed') return 'failed';
    // bro is IN the inventory but its state tag is unreadable — that is
    // shape drift, not evidence of a still-loading plugin: absence must
    // stay reserved for a valid inventory without bro
    return 'unknown';
  }
  return 'absent';
}

/** May the first board read fire without hitting an unregistered
 *  contract? `false` only on positive evidence — bro is in the host's
 *  plugin inventory but not yet active. Everything else (older host
 *  without the plugin API, shape drift, a probe error, a failed plugin)
 *  degrades to the pre-fix behavior: read now, retry ladder absorbs.
 *  The server never waits for plugins (host design, bro-oa7), so
 *  'absent' is the only state worth waiting out. */
async function serverPluginReady(context: Plugin.Context): Promise<boolean> {
  const client = context.client as {
    plugin?: { list?: (args?: unknown) => Promise<unknown> };
  };
  if (typeof client.plugin?.list !== 'function') return true;
  try {
    const state = broServerPluginState(await client.plugin.list({}));
    // 'unknown' is shape drift — waiting on a state machine we cannot
    // read is pointless, so only positive absence holds the read back
    return state !== 'absent';
  } catch {
    return true;
  }
}

/** The location-keyed board feed. Reads never queue behind another
 *  project's read, stale responses die at the boundary, and retry timers
 *  belong to the feed teardown instead of leaking past plugin reloads. */
function createBoardFeed({ context }: ContextValue): BoardFeed {
  const [board, setBoard] = createSignal<BoardView | null>(null);
  const inflight = new Set<string>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let failures = 0;
  let stopped = false;
  // rpc-readiness gate (bro-oa7): 'unknown' until the first probe,
  // 'waiting' while bro is positively absent from the host inventory,
  // 'done' once the contract must be registered (or detection gave up).
  // The server never waits for plugins — firing the board read before
  // registration is one 400 in the service log on every single boot.
  let readiness: 'unknown' | 'waiting' | 'done' = 'unknown';
  // first positive-absence probe of the current generation — the 10s
  // bypass measures elapsed time, not probe count, so event-driven
  // extra probes can neither exhaust the budget early nor stretch it
  let absentSince: number | null = null;
  // bumped on every location switch: a probe that resolves across the
  // boundary belongs to the old feed and must not touch the new gate
  let generation = 0;

  const directory = (): string | undefined => contextDirectory({ context });
  const read = (targetDirectory: string): Promise<unknown> =>
    context.client.rpc(Bro).board({}, { location: { directory: targetDirectory } });
  const current = (targetDirectory: string): boolean => !stopped && directory() === targetDirectory;

  const applyResult = (targetDirectory: string, result: unknown): void => {
    if (typeof result !== 'object' || result === null) return;
    if (!current(targetDirectory)) return;
    failures = 0;
    setBoard({
      ...(result as BroBoard),
      readAt: Date.now(),
      locationDirectory: targetDirectory,
    });
  };

  const scheduleRetry = (targetDirectory: string): void => {
    if (!current(targetDirectory)) return;
    failures += 1;
    const delay = RETRY_DELAYS_MS.at(failures - 1);
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      void refresh(targetDirectory);
    }, delay);
    retryTimers.add(timer);
  };

  let reprobePending = false;
  const reprobe = (): void => {
    // one pending re-probe at a time — plugin.updated pings and timer
    // cadence must not multiply polling chains
    if (reprobePending) return;
    reprobePending = true;
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      reprobePending = false;
      // the re-probe exists only while the gate is open: once readiness
      // settled (activation, bypass) it has no work, and it refreshes
      // the current location rather than the directory it was armed for
      if (readiness !== 'done') void refresh();
    }, 500);
    retryTimers.add(timer);
  };

  const refresh = async (targetDirectory = directory()): Promise<void> => {
    if (targetDirectory === undefined) {
      setBoard(null);
      return;
    }
    if (!current(targetDirectory) || inflight.has(targetDirectory)) return;
    if (readiness !== 'done') {
      // positive absence holds the read back — this is the whole fix:
      // a board fetch into an unregistered contract is one logged 400
      // per boot. The bypass bound keeps detection drift (renamed id,
      // changed inventory shape) from silencing the board forever:
      // past it, the pre-fix behavior takes over and the ladder absorbs.
      const probeGeneration = generation;
      const ready = await serverPluginReady(context);
      // the probe resolves asynchronously — a location switch, teardown,
      // or a sibling refresh that already claimed the read must not be
      // overwritten by this stale completion
      if (
        probeGeneration !== generation ||
        !current(targetDirectory) ||
        inflight.has(targetDirectory)
      )
        return;
      if (ready) {
        readiness = 'done';
        absentSince = null;
      } else {
        readiness = 'waiting';
        if (absentSince === null) absentSince = Date.now();
        if (Date.now() - absentSince < 10_000) {
          reprobe();
          return;
        }
        readiness = 'done';
        absentSince = null;
      }
    }
    inflight.add(targetDirectory);
    try {
      applyResult(targetDirectory, await read(targetDirectory));
    } catch {
      // the server part is not there (or the rig has no bro) — keep the
      // last same-location board rather than blanking the sidebar on a
      // transient error
      scheduleRetry(targetDirectory);
    } finally {
      inflight.delete(targetDirectory);
    }
  };

  // The TUI context exposes location as a plain value, not a documented
  // subscription. Reconcile it on a cheap local clock instead of trusting
  // Solid tracking across host versions: a location change clears the old
  // board before the new project's first read can complete.
  let lastDirectory = directory();
  const reconcileLocation = (): void => {
    const nextDirectory = directory();
    if (nextDirectory === lastDirectory) return;
    lastDirectory = nextDirectory;
    failures = 0;
    // the readiness budget is per-location: a directory switch reopens
    // the gate with a fresh 10s bypass instead of inheriting the time
    // the previous location already spent probing
    readiness = 'unknown';
    absentSince = null;
    generation += 1;
    setBoard(null);
    if (nextDirectory !== undefined) void refresh(nextDirectory);
  };
  const locationTimer = setInterval(reconcileLocation, LOCATION_POLL_MS);
  locationTimer.unref();
  // Host data events are the closest public invalidation signal opencode
  // exposes; they make the common location switch immediate while the
  // one-second local reconcile remains the no-event fallback.
  const stopDataListen = context.data.listen(event => {
    reconcileLocation();
    // the host publishes plugin.updated (empty payload) as each plugin
    // settles — while the readiness gate is open it is the prompt
    // re-probe, so the first board read lands the moment registration
    // completes rather than up to 500ms later
    const details = objectRecord(event).details;
    if (readiness === 'waiting' && objectRecord(details).type === 'plugin.updated') {
      void refresh();
    }
  });

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    stopDataListen();
    clearInterval(locationTimer);
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
  };

  return { board, directory, read, refresh, stop };
}

function objectRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function attentionDetails(event: unknown): {
  title: string;
  message: string;
  severity: 'info' | 'warning' | 'error';
} {
  const data = objectRecord(objectRecord(event).data);
  const rawTitle = data.title;
  const rawMessage = data.message;
  const rawSeverity = data.severity;
  return {
    title: typeof rawTitle === 'string' && rawTitle !== '' ? rawTitle : 'bro',
    message: typeof rawMessage === 'string' ? rawMessage : '',
    severity: rawSeverity === 'error' ? 'error' : rawSeverity === 'warning' ? 'warning' : 'info',
  };
}

function showAttention({ context, event }: ContextValue & { event: unknown }): void {
  const details = attentionDetails(event);
  context.ui.toast.show({
    title: `bro • ${details.title}`,
    message: clip({ text: details.message }),
    variant: details.severity,
    duration: 10_000,
  });
  // the sound comes from the host's attention config — bro only names
  // the event, never plays a file itself
  void context.attention
    .notify({
      title: details.title,
      message: details.message,
      sound: { name: details.severity === 'error' ? 'error' : 'default' },
    })
    .catch(() => {});
}

/** The contract's events are host-global. Only the current location may
 *  refresh this board or surface its attention toast. */
function registerBoardEvents({
  context,
  refresh,
}: ContextValue & { refresh: BoardFeed['refresh'] }): Array<() => void> {
  const stops: Array<() => void> = [];
  try {
    const sub = context.client.rpc(Bro);
    stops.push(
      sub.events.on('changed', event => {
        if (matchesContextLocation({ context, event })) void refresh();
      })
    );
    stops.push(
      sub.events.on('attention', event => {
        if (!matchesContextLocation({ context, event })) return;
        showAttention({ context, event });
      })
    );
  } catch {
    // no RPC client — the board poll still works
  }
  return stops;
}

function commandVerb(input: string | undefined): string[] {
  const args = splitArgs({ input: input ?? '' });
  return args.length > 0 ? args : ['status'];
}

function statusBody({ board, verb }: { board: BroBoard | undefined; verb: string[] }): string {
  if (verb.length !== 1 || verb[0] !== 'status') {
    return `bro ${verb.join(' ')} — the board is above`;
  }
  return [
    `in work: ${board?.inWork.length ?? 0}`,
    `ready: ${board?.readyTotal ?? 0}`,
    `agents: ${board?.agents.length ?? 0}`,
    board?.act ? `PR #${board.act.pr} needs attention` : '',
  ]
    .filter(line => line !== '')
    .join('\n');
}

async function runStatusCommand({
  context,
  feed,
  input,
}: ContextValue & { feed: BoardFeed; input?: string }): Promise<void> {
  const verb = commandVerb(input);
  const title = `bro ${verb.join(' ')}`;
  const directory = feed.directory();
  if (directory === undefined) {
    context.ui.toast.show({
      title,
      message: 'waiting for opencode to resolve this location',
      variant: 'info',
      duration: 8000,
    });
    return;
  }
  try {
    const result = await feed.read(directory);
    if (feed.directory() !== directory) return;
    context.ui.toast.show({
      title,
      message: clip({ text: statusBody({ board: result as BroBoard | undefined, verb }) }),
      variant: 'info',
      duration: 10_000,
    });
  } catch {
    if (feed.directory() !== directory) return;
    context.ui.toast.show({
      title,
      message: 'bro is not reachable from this opencode',
      variant: 'warning',
      duration: 8000,
    });
  }
}

function registerCommands({ context, feed }: ContextValue & { feed: BoardFeed }): void {
  context.keymap.layer(() => ({
    mode: 'global',
    commands: [
      {
        id: 'bro.status',
        title: 'Show bro status',
        group: 'bro',
        palette: true,
        slash: { name: 'bro', arguments: true },
        run: async (input?: string) => {
          await runStatusCommand({ context, feed, input });
        },
      },
      {
        id: 'bro.board',
        title: 'Open the bro board',
        group: 'bro',
        palette: true,
        run: () => {
          void feed.refresh();
          context.ui.panel.open('bro.board');
        },
      },
    ],
    bindings: ['bro.status', 'bro.board'],
  }));
}

/* the plugin                                                            */
/* -------------------------------------------------------------------- */

export default Plugin.define({
  id: 'bro.cli',
  setup(context) {
    // The board comes from the server part over the RPC contract. The
    // client is re-read on every call — it changes when the server
    // restarts, and a stale client would reject forever.
    const feed = createBoardFeed({ context });
    const stops = [feed.stop, ...registerBoardEvents({ context, refresh: feed.refresh })];

    void feed.refresh();
    const timer = setInterval(() => {
      void feed.refresh();
    }, POLL_MS);
    timer.unref();

    // The palette/slash command — runs a bro verb and shows the output.
    registerCommands({ context, feed });

    const releaseSlot = context.ui.slot({
      append: 'sidebar.content',
      render: () => <BroBoardWidget context={context} board={feed.board} />,
    });

    const releasePanel = context.ui.slot({
      append: 'session.panel',
      render: panel => (
        <Show when={panel.name === 'bro.board'}>
          <BroBoardPanel context={context} board={feed.board} />
        </Show>
      ),
    });

    return () => {
      clearInterval(timer);
      releaseSlot();
      releasePanel();
      for (const stop of stops) {
        try {
          stop();
        } catch {
          // an already-closed subscription must not break teardown
        }
      }
    };
  },
});
