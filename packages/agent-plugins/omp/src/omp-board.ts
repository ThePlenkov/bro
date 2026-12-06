/**
 * The interactive `/bro board` overlay.
 *
 * The overlay deliberately uses omp's rows-object escape hatch rather than
 * JSX: the shipped adapter is one dependency-free file, and a rows object
 * still receives focus, raw keys, repaint requests and disposal through
 * `ctx.ui.custom`. All interaction state is local to the view; every `r`
 * re-probes `bro status --json` through the driver's normal CLI path.
 */
import { clip, type BoardStatus } from '@broject/adapter-core/core';
import type { OmpContext, OmpCustomFactory, OmpRowsView } from './omp-api.ts';

type BaseBead = NonNullable<NonNullable<BoardStatus['beads']>['inProgress']>[number];
type BaseAgent = NonNullable<NonNullable<BoardStatus['fleet']>['agents']>[number];

export interface OverlayBead extends BaseBead {
  priority?: number;
  issue_type?: string;
  assignee?: string;
  created_at?: string;
}

export interface OverlayAgent extends BaseAgent {
  agentId?: string;
  log?: string;
  cause?: string;
  pid?: number;
  worktree?: string;
  provider?: string;
  model?: string;
}

/** The board JSON fields the overlay reads. `mols`, `gates` and
 *  `attention` are optional forward-compatible planes: current
 *  `bro status --json` does not always carry them, so the overlay also
 *  derives molecule and gate rows from bead state. */
export interface OverlayStatus extends BoardStatus {
  dir?: string;
  beads?: {
    inProgress?: OverlayBead[];
    ready?: OverlayBead[];
    readyTotal?: number;
  };
  fleet?: { maxConcurrent?: number; agents?: OverlayAgent[] };
  watch?: { attention?: number; ageMs?: number; futureMs?: number; writerSkewed?: boolean } | null;
  sync?: { behind?: number; upstream?: string } | null;
  build?: {
    session?: string;
    via?: string;
    ts?: number;
    behind?: boolean;
    mine?: boolean | null;
  } | null;
  act?: {
    pr?: number;
    url?: string;
    gate?: string;
    blockers?: string[];
    openThreads?: number;
    ciPending?: number;
    ciFailing?: number;
  } | null;
  worktrees?: Array<{ name?: string; branch?: string; state?: string; claim?: string }>;
  mols?: unknown;
  gates?: unknown;
  attention?: unknown;
}

export interface BoardRow {
  key: string;
  label: string;
  detail: string[];
}

export interface BoardSection {
  title: string;
  rows: BoardRow[];
}

export type BoardInputAction = 'up' | 'down' | 'toggle' | 'refresh' | 'close' | 'none';

export const BOARD_FOOTER = '↑/↓ navigate · Enter/Space detail · r refresh · q/Esc close';

const INPUT_ACTIONS = new Map<string, BoardInputAction>([
  ['\x1b[A', 'up'],
  ['\x1bOA', 'up'],
  ['\x1b[B', 'down'],
  ['\x1bOB', 'down'],
  ['\r', 'toggle'],
  ['\n', 'toggle'],
  [' ', 'toggle'],
  ['r', 'refresh'],
  ['R', 'refresh'],
  ['q', 'close'],
  ['Q', 'close'],
  ['\x1b', 'close'],
]);

/** Decode the raw key bytes omp hands a rows object. */
export function boardInputAction(data: string): BoardInputAction {
  return INPUT_ACTIONS.get(data) ?? 'none';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function controlish(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code < 0xa0);
}

/** Flatten external text into one terminal-safe row. Control bytes —
 *  including ESC — become spaces so bead/agent text cannot inject terminal
 *  control sequences into the overlay. */
function clean(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += controlish(code) ? ' ' : char;
  }
  return out;
}

function present(parts: Array<string | undefined>): string[] {
  return parts.filter((part): part is string => part !== undefined && part !== '');
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? clean(value) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function numberText(label: string, value: unknown): string | undefined {
  const number = finiteNumber(value);
  return number === undefined ? undefined : `${label} ${number}`;
}

function stringText(label: string, value: unknown): string | undefined {
  const valueText = text(value);
  return valueText === undefined ? undefined : `${label} ${valueText}`;
}

function recordRows<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter(item => isRecord(item)) as T[]) : [];
}

function inProgressBeads(status: OverlayStatus | null): OverlayBead[] {
  return recordRows<OverlayBead>(status?.beads?.inProgress);
}

function readyBeads(status: OverlayStatus | null): OverlayBead[] {
  return recordRows<OverlayBead>(status?.beads?.ready);
}

function fleetAgents(status: OverlayStatus | null): OverlayAgent[] {
  return recordRows<OverlayAgent>(status?.fleet?.agents);
}

function runningAgents(status: OverlayStatus | null): OverlayAgent[] {
  return fleetAgents(status).filter(agent => agent.state === 'running');
}

interface SummaryFacts {
  status: OverlayStatus;
  inProgress: OverlayBead[];
  running: OverlayAgent[];
}

function pluralCount(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function syncDetail(sync: OverlayStatus['sync']): string | undefined {
  if (!sync?.behind) {
    return undefined;
  }
  return `behind ${sync.behind} from ${sync.upstream ?? 'upstream'}`;
}

function drillDetail(drill: OverlayStatus['drill']): string | undefined {
  const frame = drill?.frame;
  if (!frame) {
    return undefined;
  }
  return `drill ${frame.id ?? '?'} — ${frame.title ?? ''}`;
}

function buildDetail(build: OverlayStatus['build']): string | undefined {
  if (!build?.via) {
    return undefined;
  }
  return `build ${build.via} by ${build.session ?? '?'}`;
}

function summaryParts(facts: SummaryFacts): string[] {
  const maxConcurrent = finiteNumber(facts.status.fleet?.maxConcurrent) ?? 0;
  const readyTotal = finiteNumber(facts.status.beads?.readyTotal) ?? 0;
  const dirty = finiteNumber(facts.status.dirty) ?? 0;
  const cap = maxConcurrent > 0 ? `/${maxConcurrent}` : '';
  const parts = [
    `branch ${text(facts.status.branch) ?? '?'}`,
    `${facts.inProgress.length} active`,
    `ready ${readyTotal}`,
    `fleet ${facts.running.length}${cap}`,
  ];
  if (dirty > 0) {
    parts.push(`dirty ${dirty}`);
  }
  return parts;
}

function summaryDetails(facts: SummaryFacts): string[] {
  const watchAttention = finiteNumber(facts.status.watch?.attention);
  return present([
    stringText('dir', facts.status.dir),
    stringText('branch', facts.status.branch),
    syncDetail(facts.status.sync),
    drillDetail(facts.status.drill),
    watchAttention ? `watch attention ${watchAttention}` : undefined,
    buildDetail(facts.status.build),
    pluralCount(facts.inProgress.length, 'in-progress bead'),
    pluralCount(facts.running.length, 'running fleet agent'),
  ]);
}

function summaryRow(status: OverlayStatus | null): BoardRow {
  if (status === null) {
    return {
      key: 'summary',
      label: 'status unavailable',
      detail: ['bro status --json did not answer — press r to retry'],
    };
  }
  const facts = { status, inProgress: inProgressBeads(status), running: runningAgents(status) };
  return {
    key: 'summary',
    label: summaryParts(facts).join(' · '),
    detail: summaryDetails(facts),
  };
}

function beadDetail(bead: OverlayBead, lane?: string): string[] {
  return present([
    stringText('title', bead.title),
    stringText('lane', lane),
    stringText('type', bead.issue_type),
    typeof bead.priority === 'number' ? `priority P${bead.priority}` : undefined,
    stringText('assignee', bead.assignee),
    stringText('created', bead.created_at),
    stringText('link', bead.link),
  ]);
}

function beadRow(bead: OverlayBead, keyPrefix: string, lane?: string): BoardRow {
  const id = bead.id ?? '?';
  const link = bead.link === undefined ? '' : `  ${bead.link}`;
  return {
    key: `${keyPrefix}:${id}`,
    label: `◐ ${id}  ${bead.title ?? ''}${link}`,
    detail: beadDetail(bead, lane),
  };
}

function inProgressSection(status: OverlayStatus | null): BoardSection {
  return {
    title: 'in-progress beads',
    rows: inProgressBeads(status).map(bead => beadRow(bead, 'bead', 'in-progress')),
  };
}

function agentDetail(agent: OverlayAgent): string[] {
  return present([
    stringText('backend', agent.backend),
    stringText('state', agent.state),
    stringText('step', agent.step),
    stringText('cause', agent.cause),
    stringText('provider', agent.provider),
    stringText('model', agent.model),
    stringText('worktree', agent.worktree),
    numberText('pid', agent.pid),
    stringText('log', agent.log),
  ]);
}

function agentRow(agent: OverlayAgent): BoardRow {
  const id = agent.id ?? '?';
  const step = agent.step === undefined ? '' : `  ${agent.step}`;
  return {
    key: `agent:${id}`,
    label: `▶ ${id}  ${agent.backend ?? ''}${step}`,
    detail: agentDetail(agent),
  };
}

function fleetSection(status: OverlayStatus | null): BoardSection {
  return {
    title: 'running fleet agents',
    rows: runningAgents(status).map(agent => agentRow(agent)),
  };
}

interface LaneBead {
  bead: OverlayBead;
  lane: string;
}

function laneBeads(status: OverlayStatus | null): LaneBead[] {
  const inProgress = inProgressBeads(status).map(bead => ({ bead, lane: 'in-progress' }));
  const ready = readyBeads(status).map(bead => ({ bead, lane: 'ready' }));
  return [...inProgress, ...ready];
}

function directRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(item => isRecord(item)) : [];
}

function orFallback(detail: string[], fallback: string): string[] {
  return detail.length > 0 ? detail : [fallback];
}

function directMolRows(status: OverlayStatus | null): BoardRow[] {
  return directRecords(status?.mols).map((mol, index) => {
    const id = text(mol.id) ?? `mol-${index + 1}`;
    const title = text(mol.title) ?? '';
    const label = `◆ ${id}  ${title}`;
    return {
      key: `mol:${id}`,
      label,
      detail: orFallback(
        present([
          stringText('title', mol.title),
          stringText('status', mol.status),
          stringText('step', mol.step),
        ]),
        label
      ),
    };
  });
}

function derivedMolRows(status: OverlayStatus | null): BoardRow[] {
  return laneBeads(status)
    .filter(lane => lane.bead.issue_type === 'molecule')
    .map(lane => {
      const row = beadRow(lane.bead, 'mol', lane.lane);
      return { ...row, label: row.label.replace('◐', '◆') };
    });
}

function molsSection(status: OverlayStatus | null): BoardSection {
  const direct = directMolRows(status);
  return { title: 'mols', rows: direct.length > 0 ? direct : derivedMolRows(status) };
}

function humanGateRows(status: OverlayStatus | null): BoardRow[] {
  return laneBeads(status)
    .filter(lane => (lane.bead.title ?? '').trim().toUpperCase().startsWith('HUMAN GATE'))
    .map(lane => {
      const row = beadRow(lane.bead, 'gate', lane.lane);
      return { ...row, label: row.label.replace('◐', '⚑') };
    });
}

function directGateRows(status: OverlayStatus | null): BoardRow[] {
  return directRecords(status?.gates).map((gate, index) => {
    const id = text(gate.id) ?? `gate-${index + 1}`;
    const label = `⚑ ${id}  ${text(gate.title) ?? ''}`;
    return {
      key: `gate:${id}`,
      label,
      detail: orFallback(
        present([
          stringText('title', gate.title),
          stringText('status', gate.status),
          stringText('owner', gate.owner),
          stringText('url', gate.url),
        ]),
        label
      ),
    };
  });
}

function actRows(status: OverlayStatus | null): BoardRow[] {
  const act = status?.act;
  if (act === null || act === undefined) {
    return [];
  }
  const pr = typeof act.pr === 'number' ? `#${act.pr}` : 'PR';
  const blockerRows = Array.isArray(act.blockers) ? act.blockers : [];
  const blockers = blockerRows
    .filter(item => typeof item === 'string')
    .map(blocker => `blocker ${blocker}`);
  const label = `act ${pr}  ${act.gate ?? 'unknown'}`;
  return [
    {
      key: `act:${pr}`,
      label,
      detail: orFallback(
        present([
          stringText('url', act.url),
          numberText('open threads', act.openThreads),
          numberText('CI pending', act.ciPending),
          numberText('CI failing', act.ciFailing),
          ...blockers,
        ]),
        label
      ),
    },
  ];
}

function directAttentionRows(status: OverlayStatus | null): BoardRow[] {
  if (!Array.isArray(status?.attention)) {
    return [];
  }
  return status.attention
    .filter(item => typeof item === 'string')
    .map((item, index) => ({
      key: `attention:${index}:${item}`,
      label: `! ${item}`,
      detail: [item],
    }));
}

function watchAttentionRows(status: OverlayStatus | null): BoardRow[] {
  const count = status?.watch?.attention;
  if (typeof count !== 'number') {
    return [];
  }
  if (count <= 0) {
    return [];
  }
  if (directAttentionRows(status).length > 0) {
    return [];
  }
  return [
    {
      key: 'watch-attention',
      label: `! watch attention ${count}`,
      detail: [
        'the watch heartbeat reports open attention items — run bro watch for the full list',
      ],
    },
  ];
}

function gatesSection(status: OverlayStatus | null): BoardSection {
  const direct = directGateRows(status);
  const gates = direct.length > 0 ? direct : humanGateRows(status);
  return {
    title: 'gates/attention',
    rows: [
      ...gates,
      ...actRows(status),
      ...directAttentionRows(status),
      ...watchAttentionRows(status),
    ],
  };
}

/** Build the overlay's five fixed sections from one status snapshot. */
export function buildBoardSections(status: OverlayStatus | null): BoardSection[] {
  return [
    { title: 'summary', rows: [summaryRow(status)] },
    inProgressSection(status),
    fleetSection(status),
    molsSection(status),
    gatesSection(status),
  ];
}

/** Every selectable row in display order. Section headers and empty-section
 *  placeholders are visual only. */
export function flattenBoardRows(sections: BoardSection[]): BoardRow[] {
  return sections.flatMap(section => section.rows.map(row => row));
}

export interface SelectionMove {
  count: number;
  current: number;
  delta: number;
}

/** Clamp cursor movement; the first and last rows do not wrap. */
export function moveSelectionIndex(move: SelectionMove): number {
  if (move.count <= 0) {
    return 0;
  }
  return Math.min(move.count - 1, Math.max(0, move.current + move.delta));
}

interface RefreshSelection {
  rows: BoardRow[];
  key: string | undefined;
  fallback: number;
}

function selectionAfterRefresh(selection: RefreshSelection): number {
  const found =
    selection.key === undefined ? -1 : selection.rows.findIndex(row => row.key === selection.key);
  if (found >= 0) {
    return found;
  }
  return selection.rows.length === 0 ? 0 : Math.min(selection.fallback, selection.rows.length - 1);
}

interface RowRender {
  row: BoardRow;
  selected: boolean;
  expanded: ReadonlySet<string>;
}

function rowLines(render: RowRender): string[] {
  const open = render.expanded.has(render.row.key);
  const cursor = render.selected ? '›' : ' ';
  const head = `${cursor} ${open ? '▾' : '▸'} ${render.row.label}`;
  if (!open) {
    return [head];
  }
  return [head, ...render.row.detail.map(line => `    ${line}`)];
}

interface SectionRender {
  section: BoardSection;
  selectedKey: string | undefined;
  expanded: ReadonlySet<string>;
}

function sectionLines(render: SectionRender): string[] {
  const lines = [`${render.section.title} (${render.section.rows.length})`];
  if (render.section.rows.length === 0) {
    lines.push('  (none)');
    return lines;
  }
  for (const row of render.section.rows) {
    lines.push(
      ...rowLines({ row, selected: row.key === render.selectedKey, expanded: render.expanded })
    );
  }
  return lines;
}

interface FitLine {
  line: string;
  width: number;
}

function fit(input: FitLine): string {
  return clip(clean(input.line), Math.max(1, input.width));
}

export interface BoardRenderState {
  sections: BoardSection[];
  selectedIndex: number;
  expanded: ReadonlySet<string>;
  message: string;
  width: number;
}

/** Render the complete overlay at a terminal width. */
export function renderBoardOverlay(state: BoardRenderState): readonly string[] {
  const rows = flattenBoardRows(state.sections);
  const selectedKey = rows.at(state.selectedIndex)?.key;
  const header = state.message === '' ? 'bro board' : `bro board — ${state.message}`;
  const lines = [header, ''];
  for (const section of state.sections) {
    lines.push(...sectionLines({ section, selectedKey, expanded: state.expanded }), '');
  }
  lines.push(BOARD_FOOTER);
  return lines.map(line => fit({ line, width: state.width }));
}

export interface BoardOverlayOptions {
  status: OverlayStatus | null;
  refresh(): Promise<OverlayStatus | null>;
  done(): void;
  requestRender(): void;
  /** Start a fresh probe as the view mounts — the opening probe must not
   *  keep the slash command waiting on a slow CLI before any UI appears. */
  refreshOnOpen?: boolean;
}

/** Create the focused rows component omp mounts as the overlay. */
export function createBoardOverlay(options: BoardOverlayOptions): OmpRowsView {
  let sections = buildBoardSections(options.status);
  let selectedIndex = 0;
  const expanded = new Set<string>();
  let message = '';
  let closed = false;
  let refreshing = false;
  let refreshSeq = 0;

  const rows = (): BoardRow[] => flattenBoardRows(sections);
  const selectedKey = (): string | undefined => rows().at(selectedIndex)?.key;
  const close = (): void => {
    if (!closed) {
      closed = true;
      options.done();
    }
  };
  const move = (delta: number): void => {
    selectedIndex = moveSelectionIndex({ count: rows().length, current: selectedIndex, delta });
  };
  const toggle = (): void => {
    const key = selectedKey();
    if (key === undefined) {
      return;
    }
    if (expanded.has(key)) {
      expanded.delete(key);
    } else {
      expanded.add(key);
    }
  };
  const finishRefresh = (
    next: OverlayStatus | null,
    seq: number,
    key: string | undefined,
    fallback: number
  ): void => {
    if (closed || seq !== refreshSeq) {
      return;
    }
    refreshing = false;
    if (next !== null) {
      sections = buildBoardSections(next);
      selectedIndex = selectionAfterRefresh({ rows: rows(), key, fallback });
      message = 'refreshed';
    } else {
      message = 'refresh failed — keeping last board';
    }
    options.requestRender();
  };
  /** Await the probe inside the try so both a synchronous throw and a
   *  rejection land in the same finish path, then swallow the returned
   *  promise — every outcome is already handled. */
  const runRefresh = async (
    seq: number,
    key: string | undefined,
    fallback: number
  ): Promise<void> => {
    try {
      const next = await options.refresh();
      finishRefresh(next, seq, key, fallback);
    } catch {
      finishRefresh(null, seq, key, fallback);
    }
  };
  const startRefresh = (): void => {
    if (refreshing) {
      return;
    }
    refreshing = true;
    message = 'refreshing…';
    const seq = ++refreshSeq;
    void runRefresh(seq, selectedKey(), selectedIndex);
  };
  const act = (action: BoardInputAction): void => {
    switch (action) {
      case 'up':
        move(-1);
        break;
      case 'down':
        move(1);
        break;
      case 'toggle':
        toggle();
        break;
      case 'refresh':
        startRefresh();
        break;
      case 'close':
        close();
        break;
      case 'none':
        break;
    }
  };

  if (options.refreshOnOpen === true) {
    startRefresh();
  }

  return {
    render(width) {
      return renderBoardOverlay({ sections, selectedIndex, expanded, message, width });
    },
    handleInput(data) {
      if (!closed) {
        act(boardInputAction(data));
      }
    },
    dispose() {
      closed = true;
    },
  };
}

/** Parse the CLI's status payload without letting a malformed board break
 *  the host. */
export function parseBoardStatus(stdout: string): OverlayStatus | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return isRecord(parsed) ? (parsed as OverlayStatus) : null;
  } catch {
    return null;
  }
}

export interface BoardCommandHost {
  run(args: string[], cwd: string): Promise<{ code: number; stdout: string }>;
  /** The passive board's latest snapshot — paint it immediately while the
   *  overlay's opening refresh is still in flight. */
  initial?: OverlayStatus | null;
}

/** Re-probe `bro status --json` through the shared driver path. */
/** Rejections PROPAGATE: a failed spawn or driver outage is not an empty
 *  board. The overlay's refresh path catches and surfaces it as the visible
 *  'refresh failed' message — null here means only "bro answered but the
 *  answer was not a board" (nonzero exit or unparseable payload). */
export async function probeBoardStatus(
  host: BoardCommandHost,
  cwd: string
): Promise<OverlayStatus | null> {
  const result = await host.run(['status', '--json'], cwd);
  return result.code === 0 ? parseBoardStatus(result.stdout) : null;
}

/** Interactive means more than `hasUI`: RPC can expose UI-like dialogs while
 *  `custom()` is still unsupported, so the overlay requires omp's TUI mode. */
export function canOpenBoardOverlay(ctx: OmpContext): boolean {
  return ctx.hasUI && ctx.mode === 'tui' && typeof ctx.ui.custom === 'function';
}

function notifyBoardUnavailable(ctx: OmpContext): void {
  try {
    ctx.ui.notify('bro board requires the interactive TUI', 'warning');
  } catch {
    // notifications are advisory — a headless host may no-op or drop them
  }
}

/** Open the overlay; resolves when q/Esc closes it. False means the host was
 *  headless or too old for `ui.custom` (the user was notified where possible). */
export async function openBoardOverlay(ctx: OmpContext, host: BoardCommandHost): Promise<boolean> {
  const ui = ctx.ui;
  if (!canOpenBoardOverlay(ctx) || ui.custom === undefined) {
    notifyBoardUnavailable(ctx);
    return false;
  }
  const factory: OmpCustomFactory<void> = (customUi, _theme, _keybindings, done) =>
    createBoardOverlay({
      status: host.initial ?? null,
      refresh: () => probeBoardStatus(host, ctx.cwd),
      done,
      requestRender: () => {
        customUi.requestRender();
      },
      refreshOnOpen: true,
    });
  try {
    // Invoke through the object so `this` stays bound — no unbound method.
    await ui.custom(factory, { overlay: true });
    return true;
  } catch {
    notifyBoardUnavailable(ctx);
    return false;
  }
}

/** `/bro board` interception — true even when headless, because the command
 *  was recognized and must not fall through to the CLI as an unknown verb. */
export async function handleBoardCommand(
  argv: string[],
  ctx: OmpContext,
  host: BoardCommandHost
): Promise<boolean> {
  if (argv[0] !== 'board') {
    return false;
  }
  await openBoardOverlay(ctx, host);
  return true;
}
