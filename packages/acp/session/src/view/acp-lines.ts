/** Our own control kit — the row language we studied in their
 *  `conversation/` layer, reimplemented against our theme (addendum
 *  6: no git dependency — their layout lives in our code now, never
 *  an import). Every acp-impl item carries its source `Item` on `vi`;
 *  the view calls `acpLine` per row and paints the segments. */

import type {
  MarkerItem,
  PermissionRecordItem,
  PlanItem,
  Item as TheirItem,
  ThoughtItem,
  ToolCallItem,
} from '@broject/acp-model';
import { theme } from './theme.ts';

/** One painted cell — `token` names the semantic role (theme resolves
 *  it), `fill` names a surface role for the cell/row background. */
export interface Segment {
  text: string;
  token: string;
  fill?: string;
}

/** One expanded-body row — `fill` washes the whole row (diff lines). */
export interface CardLine {
  segments: Segment[];
  fill?: string;
}

/** The token → paint table (our theme, their roles). */
interface SegStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  dim?: boolean;
}

const TOKENS: Record<string, SegStyle> = {
  'glyph.ok': { fg: theme.success },
  'glyph.err': { fg: theme.error },
  'glyph.live': { fg: theme.warning },
  kind: { fg: theme.muted },
  title: { fg: theme.text },
  arg: { fg: theme.muted, dim: true },
  tail: { fg: theme.muted, dim: true },
  marker: { fg: theme.muted, dim: true },
  thought: { fg: theme.amber },
  'thought.body': { fg: theme.muted, italic: true, dim: true },
  'diff.path': { fg: theme.accent },
  'diff.add': { fg: theme.success },
  'diff.del': { fg: theme.error },
  warn: { fg: theme.warning },
};

/** Row-fill surfaces — diff added/removed washes (dark tints that sit
 *  under the `#0a0a0a` base, their `diff.added.bg`/`diff.removed.bg`). */
const FILLS: Record<string, string> = {
  'diff.add.bg': '#14231a',
  'diff.del.bg': '#2a1518',
};

/** A `CardLine`/`Segment` fill name → the row's bg color. */
export const fillColor = (name: string): string | undefined => FILLS[name];

/** A segment's paint: token → fg style; `fill` → bg. */
export const segStyle = (seg: Segment): SegStyle => {
  const style = { ...(TOKENS[seg.token] ?? {}) };
  if (seg.fill !== undefined) {
    const bg = FILLS[seg.fill];
    if (bg !== undefined) style.bg = bg;
  }
  return style;
};

/** Segments → plain text — the `--dump` readout's row. */
export const lineText = (segs: readonly Segment[]): string => segs.map(s => s.text).join('');

/** A plain string wrapped to width — the `wrapSegs` shape without
 *  the segment ceremony, for the TUI's plain-text rows (tool card
 *  heads, fold summaries). */
export const wrapPlain = (text: string, width: number): string[] =>
  wrapSegs([{ text, token: 'arg' }], width).map(row => row.map(seg => seg.text).join(''));

/** Width-aware soft wrap — one row of segments → as many rows as the
 *  width needs, segment text split mid-cell with the token carried
 *  onto the continuation row. This is the answer to the one-line
 *  overflow clip: a wrapped row never hides its tail behind `…`.
 *  Width accounting is the plain cell count (the row language has no
 *  wide-glyph alphabet in practice); a row narrower than 8 cells is
 *  clamped so a pathological width cannot loop forever. */
export const wrapSegs = (segs: readonly Segment[], width: number): Segment[][] => {
  const w = Math.max(8, width);
  const rows: Segment[][] = [];
  let row: Segment[] = [];
  let col = 0;
  for (const seg of segs) {
    let rest = seg.text;
    while (rest !== '') {
      const room = w - col;
      if (room <= 0) {
        rows.push(row);
        row = [];
        col = 0;
        continue;
      }
      // greedy word wrap: an overflowing slice breaks at its last
      // space (the space itself is consumed, not painted); a slice
      // without one — a long path, a URL — hard-breaks mid-token.
      // Position-0 spaces never count: a break there would paint an
      // empty row
      let take = rest.length <= room ? rest : rest.slice(0, room);
      let advance = take.length;
      if (rest.length > room) {
        const sp = take.lastIndexOf(' ');
        if (sp > 0) {
          take = rest.slice(0, sp);
          advance = sp + 1;
        }
      }
      if (take !== '') {
        const last = row[row.length - 1];
        if (last !== undefined && last.token === seg.token && last.fill === seg.fill) {
          row[row.length - 1] = { ...last, text: last.text + take };
        } else {
          row.push({
            text: take,
            token: seg.token,
            ...(seg.fill !== undefined ? { fill: seg.fill } : {}),
          });
        }
        col += take.length;
      }
      rest = rest.slice(advance);
      if (rest !== '') {
        rows.push(row);
        row = [];
        col = 0;
      }
    }
  }
  if (row.length > 0 || rows.length === 0) rows.push(row);
  return rows;
};

/** The live spinner — their braille cadence, our frame set. */
const LIVE = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const TOOL_GLYPH: Record<string, { text: string; token: string }> = {
  completed: { text: '✓', token: 'glyph.ok' },
  failed: { text: '✗', token: 'glyph.err' },
  cancelled: { text: '✗', token: 'glyph.err' },
};

const clipTo = (s: string, w: number): string =>
  s.length <= w ? s : `${s.slice(0, Math.max(0, w - 1))}…`;

/** Split file content into lines without treating an intentional blank line as
 *  absent. A final newline terminates the last line; it does not add another
 *  line to the diff card. */
const diffLines = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
};

const firstLine = (s: string): string => {
  const i = s.indexOf('\n');
  return i < 0 ? s : s.slice(0, i);
};

/** The status cell — braille while in flight, the TOOL_GLYPH table
 *  once settled (an unknown status reads as the bare `○` marker). */
const toolGlyph = (status: string, frame: number): Segment => {
  const g =
    status === 'in_progress' || status === 'pending'
      ? { text: LIVE[frame % LIVE.length] ?? '⠋', token: 'glyph.live' }
      : (Object.getOwnPropertyDescriptor(TOOL_GLYPH, status)?.value ?? {
          text: '○',
          token: 'marker',
        });
  return { text: `${g.text} `, token: g.token };
};

/** `✓ Bash arg …           #1` — the mass row: the status glyph
 *  inline, title + clipped arg dim, right-aligned tail. One compact
 *  row per call; output lives under it only when the card is open —
 *  never a box, never a rule, no `⏺` bullet (addendum 26). */
const toolLine = (item: ToolCallItem, width: number, frame: number, arg?: string): Segment[] => {
  const segs: Segment[] = [
    toolGlyph(item.toolStatus, frame),
    {
      text: firstLine(item.title === '' ? (item.toolName ?? 'tool') : item.title),
      token: 'arg',
    },
  ];
  if (item.toolKind !== undefined && item.toolKind !== null) {
    segs.push({ text: ` [${item.toolKind}]`, token: 'arg' });
  }
  const head1 = arg === undefined ? '' : firstLine(arg).trim();
  if (head1 !== '') segs.push({ text: `  ${head1}`, token: 'arg' });
  const tail = ` #${item.index}`;
  const head = lineText(segs);
  // overflow no longer clips — the row wraps (wrapSegs at the paint
  // layer); the right-aligned pad only exists in the one-line case,
  // a wrapped tail lands at the content's end
  if (head.length + tail.length <= width) {
    segs.push({ text: ' '.repeat(width - head.length - tail.length), token: 'marker' });
  }
  segs.push({ text: tail, token: 'tail' });
  return segs;
};

/** `+ Thought · <gist>` — their amber collapsed-thought row: the
 *  `+` and `Thought` in their dark amber, the thought's first line
 *  dim after `·` (opencode chrome, addendum 13). */
const thoughtLine = (item: ThoughtItem, _width: number): Segment[] => {
  const gist = firstLine(item.text).trim();
  return [
    { text: '+ ', token: 'thought' },
    { text: 'Thought', token: 'thought' },
    { text: gist === '' ? '…' : ` · ${gist}`, token: 'thought.body' },
  ];
};

/** `◈ plan 3/7` — the checklist as one count, entries live in the
 *  side item's own rendering when expanded detail matters. */
const planLine = (item: PlanItem, _width: number): Segment[] => {
  const done = item.entries.filter(e => e.status === 'completed').length;
  return [
    { text: '◈ ', token: 'marker' },
    { text: 'plan ', token: 'kind' },
    { text: `${done}/${item.entries.length}`, token: 'title' },
  ];
};

const OUTCOME: Record<string, string> = {
  allow_once: 'allow once',
  allow_always: 'allow always',
  reject_once: 'reject once',
  reject_always: 'reject always',
};

/** `⚠ permission ‹Bash› — allow once` — points at the interactive
 *  terminal, never approves itself. */
const permissionLine = (
  item: PermissionRecordItem,
  _width: number,
  _find: (toolCallId: string) => unknown
): Segment[] => {
  const o = item.outcome;
  // A record that carries the agent's OWN options was asked of a
  // HUMAN — the line says what is on the table. A record without
  // them is the headless driver's: the old wording stays.
  const menu =
    item.options.length > 0
      ? ` — ${item.options.map((opt, i) => `${i + 1}) ${opt.name}`).join(' · ')}`
      : '';
  const label =
    o.type === 'answered'
      ? (OUTCOME[o.optionKind] ?? o.optionKind)
      : o.type === 'withdrawn'
        ? 'withdrawn'
        : o.type === 'pending'
          ? item.options.length > 0
            ? `awaiting your answer${menu}`
            : 'pending — open a terminal to handle'
          : 'denied';
  return [
    { text: '⚠ ', token: 'warn' },
    { text: 'permission ', token: 'kind' },
    { text: `‹${item.title}›`, token: 'title' },
    { text: ` — ${label}`, token: 'arg' },
  ];
};

/** `end turn · 45.4s` — the compact boundary line, their confirmed
 *  density (elapsed beats our `── turn complete ──` banner). */
type TurnEndMarker = Extract<MarkerItem, { markerKind: 'turn_end' }>;

const turnEndLine = (item: TurnEndMarker, _width: number): Segment[] => {
  const secs = (item.durationMs / 1000).toFixed(1);
  return [
    { text: 'end turn ', token: 'marker' },
    { text: `· ${secs}s`, token: 'tail' },
    { text: ` · ${item.stopReason}`, token: 'arg' },
  ];
};

/** The row-dispatch context — `width`/`frame` drive geometry and the
 *  live spinner, `findTool` resolves a permission's call, `arg` is
 *  the feed's stashed rawInput their item dropped. */
export interface LineCtx {
  width: number;
  frame: number;
  findTool: (toolCallId: string) => unknown;
  arg?: string;
}

/** The row dispatcher — their Item union → its one-line row, or []
 *  for kinds the segment language doesn't draw (messages render
 *  through the shared markdown path). */
export const acpLine = (vi: unknown, ctx: LineCtx): readonly Segment[] => {
  const item = vi as TheirItem;
  const w = Math.max(20, ctx.width);
  switch (item.kind) {
    case 'tool_call':
      return toolLine(item, w, ctx.frame, ctx.arg);
    case 'thought':
      return thoughtLine(item, w);
    case 'plan':
      return planLine(item, w);
    case 'permission_record':
      return permissionLine(item, w, ctx.findTool);
    case 'marker':
      return item.markerKind === 'turn_end' ? turnEndLine(item, w) : [];
    default:
      return [];
  }
};

const isJsonDocument = (text: string): boolean => {
  const t = text.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
};

/** Output that carries nothing — an agent reporting `(no output)` or
 *  whitespace is a silent row, and silent rows never paint. */
const EMPTY_OUTPUT = (s: string): boolean => {
  const t = s.trim();
  return t === '' || t === '(no output)';
};

/** The expanded tool body — our card language: numbered diff hunks
 *  with added/removed row fills, the terminal notice, a blank row
 *  between blocks, `▸ JSON` for pure-JSON results. Text output is
 *  capped at 3 lines then `+N more`, and `(no output)` results are
 *  dropped before any row exists. */
export const acpCardRows = /* NOSONAR typescript:S3776 */ (
  vi: unknown,
  width: number
): CardLine[] => {
  const item = vi as TheirItem;
  if (item.kind !== 'tool_call') return [];
  const w = Math.max(20, width);
  const allJson =
    item.content.length > 0 && item.content.every(c => c.type === 'text' && isJsonDocument(c.text));
  if (allJson) {
    return [{ segments: [{ text: '▸ JSON', token: 'arg' }] }];
  }
  const rows: CardLine[] = [];
  const blank = (): void => {
    if ((rows.at(-1)?.segments.length ?? 0) > 0) rows.push({ segments: [] });
  };
  let textShown = 0;
  let textHidden = 0;
  for (const c of item.content) {
    if (c.type === 'diff') {
      blank();
      rows.push({ segments: [{ text: c.path, token: 'diff.path' }] });
      const oldLines = diffLines(c.oldText ?? '');
      const newLines = diffLines(c.newText);
      oldLines.forEach((l, i) => {
        rows.push({
          fill: 'diff.del.bg',
          segments: [
            { text: `-${String(i + 1).padStart(3)} `, token: 'diff.del' },
            { text: clipTo(l, w - 5), token: 'diff.del' },
          ],
        });
      });
      newLines.forEach((l, i) => {
        rows.push({
          fill: 'diff.add.bg',
          segments: [
            { text: `+${String(i + 1).padStart(3)} `, token: 'diff.add' },
            { text: clipTo(l, w - 5), token: 'diff.add' },
          ],
        });
      });
    } else if (c.type === 'terminal_unavailable') {
      blank();
      rows.push({
        segments: [{ text: '▸ terminal output unavailable', token: 'arg' }],
      });
    } else if (c.type === 'session_reference') {
      blank();
      rows.push({
        segments: [{ text: `▸ nested session ${clipTo(c.sessionId, w - 16)}`, token: 'arg' }],
      });
    } else {
      if (EMPTY_OUTPUT(c.text)) continue;
      blank();
      for (const l of c.text.split('\n')) {
        if (l === '') continue;
        if (textShown >= 3) {
          textHidden++;
          continue;
        }
        textShown++;
        rows.push({ segments: [{ text: clipTo(l, w), token: 'arg' }] });
      }
    }
  }
  if (textHidden > 0) {
    rows.push({ segments: [{ text: `+${textHidden} more`, token: 'arg' }] });
  }
  return rows;
};

/** Their `list.ts` grouping, our item vocabulary: user / agent /
 *  activity / plan / marker. Legacy items map by kind — geometry is
 *  shared, vocabulary stays per-impl. */
export type ItemGroup = 'user' | 'agent' | 'activity' | 'plan' | 'marker' | 'time';

/** Their item kinds → the spacing group (activity is the default —
 *  tool calls, thoughts, and every non-text kind stay tight). */
const THEIR_GROUP: ReadonlyMap<TheirItem['kind'], ItemGroup> = new Map([
  ['user_message', 'user'],
  ['agent_message', 'agent'],
  ['plan', 'plan'],
  ['marker', 'marker'],
  ['permission_record', 'marker'],
]);

/** Our item kinds → the spacing group when `vi` is absent. */
const OUR_GROUP: ReadonlyMap<string, ItemGroup> = new Map([
  ['prompt', 'user'],
  ['message', 'agent'],
  ['turn', 'marker'],
  ['permission', 'marker'],
  ['time', 'time'],
]);

export const itemGroup = (item: { kind: string; vi?: unknown }): ItemGroup => {
  const vi = item.vi as TheirItem | undefined;
  if (vi !== undefined) return THEIR_GROUP.get(vi.kind) ?? 'activity';
  return OUR_GROUP.get(item.kind) ?? 'activity';
};

/** Their spacing rule: a blank row before user/agent text and on any
 *  group change; activity stays tight. A `time` head gets its blank
 *  BEFORE it (the previous group closes) and hugs its own group —
 *  `prev === 'time'` spaces nothing. */
export const spacingBefore = (prev: ItemGroup, next: ItemGroup): number =>
  prev === next && next !== 'user' && next !== 'agent' ? 0 : prev === 'time' ? 0 : 1;
