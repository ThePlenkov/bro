/**
 * The tool rows — the mass row of the feed: the compact `ToolCard`,
 * the impl's own vendored line language (`AcpSegRow`, `AcpToolBody`),
 * and the collapsed activity-run row.
 */

import type { SyntaxStyle } from '@opentui/core';
import { TextAttributes } from '@opentui/core';
import { createMemo, For, Show } from 'solid-js';
import {
  acpCardRows,
  acpLine,
  cardGlyphColor,
  fillColor,
  firstLine,
  type Segment,
  segStyle,
  type ToolItem,
  theme,
  toolBodyLines,
  toolBodyMd,
  toolTail,
  wrapPlain,
  wrapSegs,
} from '../session/src/index.ts';
import { FoldBtn, SegText, Spinner } from './widgets.tsx';

/** The tool call — the feed's mass row, never a box: status
 *  glyph + the call's name and short arg, all dim. Non-empty output
 *  renders dim+indented under it, capped at 3 lines then `+N more`;
 *  `(no output)` results paint nothing — one compact row per call
 *  (opencode grammar — the first demo's shape restored). */
export function ToolCard(props: {
  item: ToolItem;
  selected: boolean;
  syntax: SyntaxStyle;
  width: () => number;
  onToggle?: () => void;
}) {
  const tail = createMemo(() => toolTail(props.item));
  const md = createMemo(() => toolBodyMd(props.item));
  // the head WRAPS to width — the one-line `…` truncation hid the
  // command's tail and the row read as noise. A multi-line title
  // still reduces to its first line (the `…` says the expansion
  // carries the rest); that line then wraps across as many rows as
  // the width needs
  const head = createMemo(() => {
    const raw = ` ${props.item.title}${tail().kind}${tail().arg}${tail().tally}`;
    const first = firstLine(raw);
    return first === raw ? first : `${first}…`;
  });
  const headRows = createMemo(() =>
    wrapPlain(head(), Math.max(8, props.width() - 2 - (md() !== '' ? 2 : 0) - 1))
  );
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      width="100%"
      backgroundColor={props.selected ? theme.surface : undefined}
    >
      <box flexDirection="row" flexShrink={0}>
        <Show
          when={props.item.status === 'live'}
          fallback={
            <text
              fg={cardGlyphColor(props.item.status)}
              content={props.item.status === 'completed' ? '✓' : '✗'}
            />
          }
        >
          <Spinner fg={theme.warning} />
        </Show>
        <box flexDirection="column" flexGrow={1} flexShrink={0} minWidth={0}>
          <For each={headRows()}>
            {row => (
              <text fg={theme.muted} attributes={TextAttributes.DIM} content={row} flexShrink={0} />
            )}
          </For>
        </box>
        <Show when={md() !== ''}>
          <FoldBtn open={!props.item.collapsed} onToggle={props.onToggle} compact={true} />
        </Show>
      </box>
      <ToolBody {...props} />
    </box>
  );
}

/** The ≤3-line plain preview a selected (but untouched) card peeks
 *  open while j/k holds it. */
function ToolPeek(props: { item: ToolItem }) {
  const body = createMemo(() => toolBodyLines(props.item));
  return (
    <box flexDirection="column" paddingLeft={2} flexShrink={0}>
      <For each={body().lines}>
        {l => <text fg={theme.muted} attributes={TextAttributes.DIM} content={l} flexShrink={0} />}
      </For>
      <Show when={body().more > 0}>
        <text
          fg={theme.muted}
          attributes={TextAttributes.DIM}
          content={`+${body().more} more`}
          flexShrink={0}
        />
      </Show>
    </box>
  );
}

/** The card's body region — pinned open (Enter/c) shows the FULL
 *  body as real markdown (prose formats, fences highlight via
 *  tree-sitter); the j/k selection peek keeps the plain preview.
 *  The foot button keeps a close target on screen when a long body
 *  scrolls the title row away, same as the prompt card. */
function ToolBody(props: {
  item: ToolItem;
  selected: boolean;
  syntax: SyntaxStyle;
  width: () => number;
  onToggle?: () => void;
}) {
  const body = createMemo(() => toolBodyLines(props.item));
  const md = createMemo(() => toolBodyMd(props.item));
  const open = () => !props.item.collapsed && md() !== '';
  return (
    <>
      <Show
        when={open()}
        fallback={
          <Show when={props.selected && props.item.foldTouched !== true && body().lines.length > 0}>
            <ToolPeek item={props.item} />
          </Show>
        }
      >
        <box flexDirection="column" paddingLeft={2} flexShrink={0}>
          {/* maxWidth is the only constraint a <markdown> honours —
           *  flex/percent parents never reach it inside a scrollbox;
           *  without it a paragraph holds its unwrapped width and
           *  clips at the viewport edge */}
          <markdown
            content={md()}
            syntaxStyle={props.syntax}
            conceal
            streaming
            internalBlockMode="top-level"
            flexShrink={0}
            maxWidth={props.width() - 2}
          />
        </box>
      </Show>
      <Show when={open()}>
        <box flexDirection="row" flexShrink={0} width="100%">
          <box flexGrow={1} />
          <FoldBtn open={true} onToggle={props.onToggle} compact={true} />
        </box>
      </Show>
    </>
  );
}

/** A vendored `format.ts` row — the acp impl's own line language.
 *  Each segment paints through `segStyle` (their DEFAULT_THEME);
 *  selection reads as a surface wash, no box chrome. Overflow wraps
 *  to continuation rows (wrapSegs) — the one-line clip hid the
 *  command's tail behind `…` and the row read as noise. */
export function AcpSegRow(props: {
  segs: readonly Segment[];
  selected: boolean;
  width?: () => number;
}) {
  const rows = createMemo(() =>
    props.width !== undefined ? wrapSegs(props.segs, props.width()) : [props.segs]
  );
  return (
    <box
      flexDirection="column"
      width="100%"
      flexShrink={0}
      backgroundColor={props.selected ? theme.surface : undefined}
    >
      <For each={rows()}>
        {row => (
          <box flexDirection="row" width="100%" height={1} flexShrink={0}>
            <For each={row}>
              {seg => (
                <box backgroundColor={segStyle(seg).bg} height={1} flexShrink={0}>
                  <SegText seg={seg} />
                </box>
              )}
            </For>
          </box>
        )}
      </For>
    </box>
  );
}

/** The expanded card body — their `cardLines` verbatim: numbered
 *  diffs with added/removed row fills, terminal notice, `▸ JSON`
 *  for pure-JSON results, a blank row between blocks. The `│` margin
 *  hangs it under the line; row fills wash the full width. */
export function AcpToolBody(props: { item: ToolItem; syntax: SyntaxStyle; width: () => number }) {
  const rows = createMemo(() => acpCardRows(props.item.vi, props.width() - 2));
  return (
    <box flexDirection="column" flexShrink={0}>
      <For each={rows()}>
        {row => (
          <box
            flexDirection="row"
            flexShrink={0}
            width="100%"
            backgroundColor={row.fill !== undefined ? fillColor(row.fill) : undefined}
          >
            <text fg={theme.muted} attributes={TextAttributes.DIM} content={'│ '} />
            <box flexDirection="row" flexGrow={1}>
              <For each={row.segments}>{seg => <SegText seg={seg} />}</For>
            </box>
          </box>
        )}
      </For>
    </box>
  );
}

/** selection previews: a still-collapsed run shows its members
 *  while it holds the selection (j/k), Enter/c pins it open;
 *  the FoldBtn on the head row is the mouse path. */
const runPeek = (item: ToolItem, selected: boolean): boolean =>
  !item.collapsed || (selected && item.foldTouched !== true);

/** the run's head row — `▸`/`▾` marker, the run's `arg` one-liner,
 *  and the fold button. */
function AcpRunHead(props: { item: ToolItem; selected: boolean; onToggle?: () => void }) {
  const live = () => props.item.status === 'live';
  const closed = () => props.item.collapsed === true;
  return (
    <box
      flexDirection="row"
      width="100%"
      height={1}
      flexShrink={0}
      backgroundColor={props.selected ? theme.surface : undefined}
    >
      <text
        fg={theme.cyan}
        attributes={live() ? undefined : TextAttributes.DIM}
        content={closed() && (!props.selected || props.item.foldTouched === true) ? '▸ ' : '▾ '}
      />
      <text
        fg={live() ? theme.text : theme.muted}
        attributes={live() ? undefined : TextAttributes.DIM}
        content={props.item.arg ?? ''}
      />
      <box flexGrow={1} />
      <FoldBtn open={!closed()} onToggle={props.onToggle} compact={true} />
    </box>
  );
}

/** The collapsed activity run — the confirmed `▸ N tool calls · N
 *  thought · Ns` line; expanded (the card toggle still applies) it
 *  shows each member's own one-liner under the `│` gutter. */
export function AcpRunRow(props: {
  item: ToolItem;
  selected: boolean;
  width: () => number;
  frame: () => number;
  findTool: (toolCallId: string) => unknown;
  onToggle?: () => void;
}) {
  return (
    <box flexDirection="column" flexShrink={0}>
      <AcpRunHead item={props.item} selected={props.selected} onToggle={props.onToggle} />
      <Show when={runPeek(props.item, props.selected)}>
        <AcpRunMembers {...props} />
      </Show>
    </box>
  );
}

/** The run's expanded members — each one's own one-liner under
 *  the `│` gutter. */
function AcpRunMembers(props: {
  item: ToolItem;
  width: () => number;
  frame: () => number;
  findTool: (toolCallId: string) => unknown;
}) {
  return (
    <For each={props.item.runs ?? []}>
      {m => (
        <box flexDirection="row" flexShrink={0} width="100%">
          <text fg={theme.muted} attributes={TextAttributes.DIM} content={'│ '} />
          <AcpSegRow
            segs={acpLine(m, {
              width: props.width() - 2,
              frame: props.item.status === 'live' ? props.frame() : 0,
              findTool: props.findTool,
            })}
            selected={false}
            width={() => props.width() - 2}
          />
        </box>
      )}
    </For>
  );
}
