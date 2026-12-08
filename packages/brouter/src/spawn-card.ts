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
    return `▸ brouter: voided — ${decision.reason ?? 'no spawn'} · ${seconds(decision.ms)}${shadow}`;
  }
  if (decision.status === 'fallback') {
    return `▸ brouter: fallback → table order — ${
      decision.reason ?? 'the table order stands'
    } · ${seconds(decision.ms)}${shadow}`;
  }
  const name = pickName(decision) ?? decision.capacity ?? '?';
  const lane = decision.lane === undefined ? '' : ` (${decision.lane})`;
  const capacity = decision.capacity ?? 'spawn';
  return (
    `▸ brouter: ${capacity} · ${name}${lane} — decided by Jev · ` +
    `${filtersSummary(decision)} · ${seconds(decision.ms)}${shadow}`
  );
}

/** One card row, padded to the box. */
function row(label: string, value: string, width: number): string {
  const left = `  ${label}`.padEnd(14);
  return `│${left}${value}`.padEnd(width - 1).concat('│');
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
function answerOf(decision: SpawnDecision, key: string): string | undefined {
  if (key === 'capacity') {
    return decision.capacity;
  }
  if (key === 'profile') {
    return decision.profile;
  }
  if (key === 'agent_kind') {
    return decision.kind;
  }
  return decision.lane;
}

/** The questions a decided card lists, in the design's order. */
const QUESTION_LABELS: Array<[string, string]> = [
  ['capacity', 'capacity'],
  ['profile', 'profile'],
  ['agent_kind', 'kind'],
  ['lane', 'lane'],
];

/** The full card — digest, per-question answers, filters as FACTS, the
 *  pick, latency and model id. */
export function card(decision: SpawnDecision, id: string, opts: RenderOpts = {}): string {
  const lines: string[] = [top()];
  const title =
    decision.status === 'decided'
      ? `brouter spawn — decided${opts.shadow === true ? ' (shadow)' : ''}`
      : `brouter spawn — ${decision.status}`;
  lines.push(row('', title, BOX_WIDTH));
  lines.push(row('task', opts.taskDigest ?? '(no digest)', BOX_WIDTH));
  lines.push(row('decision', id, BOX_WIDTH));
  lines.push(divider('ANSWERS'));
  if (decision.status === 'decided' && decision.capacity !== undefined) {
    lines.push(row('capacity', decision.capacity, BOX_WIDTH));
    if (decision.lane !== undefined) {
      lines.push(row('lane', decision.lane, BOX_WIDTH));
    }
    if (decision.kind !== undefined) {
      lines.push(row('kind', pickName(decision) ?? decision.kind, BOX_WIDTH));
    }
    if (decision.profile !== undefined) {
      lines.push(row('profile', decision.profile, BOX_WIDTH));
    }
  } else {
    lines.push(row('result', decision.reason ?? decision.status, BOX_WIDTH));
  }
  if (Object.keys(decision.probabilities).length > 0) {
    lines.push(divider('QUESTIONS'));
    for (const [key, label] of QUESTION_LABELS) {
      const p = Object.hasOwn(decision.probabilities, key)
        ? Reflect.get(decision.probabilities, key)
        : undefined;
      if (p === undefined) {
        continue;
      }
      const value = key === 'agent_kind' ? (decision.kind ?? '—') : answerOf(decision, key);
      lines.push(row(label, `${String(value ?? '—')}  ${pct(p)}`, BOX_WIDTH));
    }
  }
  lines.push(divider('FACTS'));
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
  lines.push(divider('META'));
  lines.push(row('latency', seconds(decision.ms), BOX_WIDTH));
  lines.push(row('model', decision.modelId ?? '—', BOX_WIDTH));
  lines.push(bottom());
  return lines.join('\n');
}
