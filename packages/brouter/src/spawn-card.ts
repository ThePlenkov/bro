/**
 * The spawn decision's two cheapest explainability layers (design §5):
 * the one-line session marker and the boxed full card.
 *
 * Both render the SAME decision shape, so every surface tells the same
 * story. The rules the tests pin:
 *
 * - the session line is ONE line — an orchestrator's output is not a
 *   report;
 * - shadow is MARKED (an unspawned worker must never be mistaken for a
 *   live one, and the workspace label is not touched in shadow);
 * - an absent value is never printed as `undefined`;
 * - voided and fallback render their own honest lines, never a
 *   fabricated pick.
 */
import { stripVTControlCharacters } from 'node:util';
import type { SpawnDecision } from './spawn-decide.ts';

export interface RenderOpts {
  /** shadow mode — the decision is journaled but not acted on */
  shadow?: boolean;
  /** the task digest the card's header prints */
  taskDigest?: string;
}

/** Milliseconds as one decimal second — `0.5s`, `1.2s`. */
function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`;
}

/** `kilo/model` or the bare provider — the pick's display name. */
function pickName(decision: SpawnDecision): string | undefined {
  if (decision.kind === undefined) {
    return undefined;
  }
  return decision.model === undefined ? decision.kind : `${decision.kind}/${decision.model}`;
}

/** How many facts the filters fired — the line's only filter signal. */
function filtersSummary(decision: SpawnDecision): string {
  const n = decision.filtersFired.length;
  if (n === 0) {
    return 'no filters';
  }
  return n === 1 ? '1 filter' : `${n} filters`;
}

/** The session line — `<capacity> · <kind>/<model> (<lane>)` plus the
 *  decider, the facts and the time. A decided-but-lane-less `current`
 *  pick omits the lane parenthetical. */
export function sessionLine(decision: SpawnDecision, opts: RenderOpts = {}): string {
  const shadow = opts.shadow === true ? ' · shadow' : '';
  if (decision.status === 'voided') {
    return `▸ brouter: voided — ${flat(decision.reason ?? 'no spawn')} · ${seconds(decision.ms)}${shadow}`;
  }
  if (decision.status === 'fallback') {
    return `▸ brouter: fallback → table order — ${flat(
      decision.reason ?? 'the table order stands'
    )} · ${seconds(decision.ms)}${shadow}`;
  }
  const capacity = flat(decision.capacity ?? 'spawn');
  // a current-session decision has no kind/model — repeating the capacity
  // as the pick name renders 'current · current', so the fallback is words
  const fallbackName =
    decision.capacity === 'current' ? 'this session' : (decision.capacity ?? '?');
  const name = flat(pickName(decision) ?? fallbackName);
  const lane = decision.lane === undefined ? '' : ` (${flat(decision.lane)})`;
  return (
    `▸ brouter: ${capacity} · ${name}${lane} — decided by Jev · ` +
    `${filtersSummary(decision)} · ${seconds(decision.ms)}${shadow}`
  );
}

/** One line of rendered text — control characters flattened, length
 *  bounded: a provider error or a task digest containing a newline must
 *  never break the box (or inject extra lines into the session line). */
export function flat(text: string, max = 120): string {
  const cleaned = stripVTControlCharacters(text)
    .replace(/[\r\n\t\u0085\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(/ +/g, ' ')
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** One card row, padded to the box — the value is flattened, then WRAPPED
 *  onto continuation rows when it outruns the width: the box keeps its
 *  shape and the content keeps every word (an ellipsis would lose the
 *  reason's tail — exactly the part that explains). */
function row(label: string, value: string, width: number): string {
  const left = `  ${label}`.padEnd(14);
  const safe = flat(value, 400);
  const room = width - 17;
  if (safe.length <= room) {
    return `│${left}${safe}`.padEnd(width - 1).concat('│');
  }
  // wrap at word boundaries — a mid-word break would split the very
  // phrase the reader scans for (and any downstream match on it)
  const chunks: string[] = [];
  let tail = safe;
  while (tail.length > room) {
    const window = tail.slice(0, room + 1);
    const cut = window.lastIndexOf(' ');
    if (cut <= 0) {
      chunks.push(tail.slice(0, room));
      tail = tail.slice(room);
    } else {
      chunks.push(tail.slice(0, cut));
      tail = tail.slice(cut + 1);
    }
  }
  chunks.push(tail);
  const first = `│${left}${chunks[0]}`.padEnd(width - 1).concat('│');
  const rest = chunks.slice(1).map(c => `│${''.padEnd(14)}${c}`.padEnd(width - 1).concat('│'));
  return [first, ...rest].join('\n');
}

const BOX_WIDTH = 72;

function top(): string {
  return `┌${'─'.repeat(BOX_WIDTH - 2)}┐`;
}

function bottom(): string {
  return `└${'─'.repeat(BOX_WIDTH - 2)}┘`;
}

function divider(label: string): string {
  const text = `─ ${label} `;
  return `├${text}${'─'.repeat(Math.max(BOX_WIDTH - 2 - text.length, 0))}┤`;
}

/** A probability as a whole percent — `88%`. */
function pct(p: number | undefined): string {
  return p === undefined ? '—' : `${Math.round(p * 100)}%`;
}

/** The decision field a question id names — `agent_kind` reads `kind`. */
/** The questions a decided card lists, in the design's order. */
const QUESTION_LABELS: ReadonlyArray<
  readonly [string, string, ((decision: SpawnDecision) => string | undefined)?]
> = [
  ['isolate_worthwhile', 'isolate'],
  ['capacity', 'capacity', decision => decision.capacity],
  ['profile', 'profile', decision => decision.profile],
  ['agent_kind', 'kind', decision => decision.kind],
  ['lane', 'lane', decision => decision.lane],
];

/** The header section — title, task, decision id. Shadow marks EVERY
 *  status, not only decided: a shadow voided or fallback card that reads
 *  like an enforce one is exactly the mistake the marker exists to prevent. */
function headerSection(decision: SpawnDecision, id: string, opts: RenderOpts): string[] {
  const shadow = opts.shadow === true ? ' (shadow)' : '';
  const title = `brouter spawn — ${decision.status}${shadow}`;
  return [
    row('', title, BOX_WIDTH),
    row('task', opts.taskDigest ?? '(no digest)', BOX_WIDTH),
    row('decision', id, BOX_WIDTH),
  ];
}

/** The verdict section — the decided pick's fields, or the honest result
 *  line for voided/fallback. */
function verdictSection(decision: SpawnDecision): string[] {
  if (decision.status !== 'decided' || decision.capacity === undefined) {
    const lines = [row('result', decision.reason ?? decision.status, BOX_WIDTH)];
    // the fallback's target is part of the verdict — a card that renders
    // 'fallback' without naming WHERE the spawn falls back to hides the
    // one fact the operator needs (the table order is never a refusal)
    if (decision.to !== undefined) {
      lines.push(row('fallback', `→ ${decision.to.replace('-', ' ')}`, BOX_WIDTH));
    }
    return lines;
  }
  const lines = [row('capacity', decision.capacity, BOX_WIDTH)];
  if (decision.lane !== undefined) {
    lines.push(row('lane', decision.lane, BOX_WIDTH));
  }
  if (decision.kind !== undefined) {
    lines.push(row('kind', pickName(decision) ?? decision.kind, BOX_WIDTH));
  }
  if (decision.profile !== undefined) {
    lines.push(row('profile', decision.profile, BOX_WIDTH));
  }
  return lines;
}

function ownNumber(map: Record<string, number>, key: string): number | undefined {
  const value = Object.hasOwn(map, key) ? Reflect.get(map, key) : undefined;
  return typeof value === 'number' ? value : undefined;
}

function ownString(map: Record<string, string> | undefined, key: string): string | undefined {
  const value = map !== undefined && Object.hasOwn(map, key) ? Reflect.get(map, key) : undefined;
  return typeof value === 'string' ? value : undefined;
}

function questionAnswer(
  decision: SpawnDecision,
  key: string,
  fallback: ((decision: SpawnDecision) => string | undefined) | undefined
): string | undefined {
  return ownString(decision.topAnswers, key) ?? fallback?.(decision);
}

/** The questions section — every asked question's top answer VALUE with
 *  its probability. Values come from topAnswers (what the model said),
 *  not the decision's final fields — a voided or low-confidence decision
 *  still shows the evidence instead of a row of dashes. */
function questionsSection(decision: SpawnDecision): string[] {
  if (Object.keys(decision.probabilities).length === 0) {
    return [];
  }
  const lines = [divider('QUESTIONS')];
  for (const [key, label, fallback] of QUESTION_LABELS) {
    const p = ownNumber(decision.probabilities, key);
    if (p === undefined) continue;
    const value = questionAnswer(decision, key, fallback);
    lines.push(row(label, `${String(value ?? '—')}  ${pct(p)}`, BOX_WIDTH));
  }
  return lines;
}

/** The facts section — filters as FACTS, plus the pending capabilities. */
function factsSection(decision: SpawnDecision): string[] {
  const lines = [divider('FACTS')];
  if (decision.filtersFired.length === 0) {
    lines.push(row('filters', 'none fired', BOX_WIDTH));
  } else {
    for (const fact of decision.filtersFired) {
      lines.push(row('filter', fact, BOX_WIDTH));
    }
  }
  if (decision.pending !== undefined && decision.pending.length > 0) {
    lines.push(row('pending', decision.pending.join(', '), BOX_WIDTH));
  }
  return lines;
}

/** The full card — digest, per-question answers, filters as FACTS, the
 *  pick, latency and model id. */
export function card(decision: SpawnDecision, id: string, opts: RenderOpts = {}): string {
  return [
    top(),
    ...headerSection(decision, id, opts),
    divider('ANSWERS'),
    ...verdictSection(decision),
    ...questionsSection(decision),
    ...factsSection(decision),
    divider('META'),
    row('latency', seconds(decision.ms), BOX_WIDTH),
    row('model', decision.modelId ?? '—', BOX_WIDTH),
    bottom(),
  ].join('\n');
}
