/**
 * Review-ahead work orders (specs/BRO-21-ship.spec.md §Review-ahead,
 * slice S6) — every slice's worker receives the task, the slice's spec
 * requirements (`KEY-N#Rn`) and the repo's review policy: the
 * `REVIEW.md` gate rules (the `bro:sdd` block included) and the policy
 * conventions such as the scanner gates and the push guards. Code is
 * written against the rules that will review it (R7).
 *
 * The work order carries nothing more — no stage names, no verdicts:
 * a worker never sees the pipeline that drives it.
 */

/** The repo's review policy, as the work order quotes it. */
export interface ReviewPolicy {
  /** `REVIEW.md`, trimmed — the gate rules the review stage applies */
  review: string;
  /** the `bro:sdd` blocks of `REVIEW.md`, in order */
  sdd: string[];
  /** further policy conventions (scanner gates, …), one line each */
  conventions: string[];
}

export interface WorkOrderInput {
  /** the slice bead id — the task the worker claims */
  task: string;
  title: string;
  /** the spec key the requirements belong to (`BRO-21`) */
  spec: string;
  /** the slice's requirement anchors (`R7`), in order */
  requirements: readonly string[];
  /** anchor → requirement text, from the spec */
  texts: ReadonlyMap<string, string>;
  policy: ReviewPolicy;
  /** the `ship.prePush` guard commands — run before every push */
  prePush: readonly string[];
}

export class WorkOrderError extends Error {
  constructor(message: string) {
    super(`work order: ${message}`);
    this.name = 'WorkOrderError';
  }
}

const SDD_BEGIN = '<!-- BEGIN bro:sdd -->';
const SDD_END = '<!-- END bro:sdd -->';

/** The `bro:sdd` blocks of a `REVIEW.md` — the text between each
 *  BEGIN/END marker pair. An unterminated block fails loud: a
 *  half-read gate rule would be a silently weaker one. */
export function sddBlocks(review: string): string[] {
  const out: string[] = [];
  let at = review.indexOf(SDD_BEGIN);
  while (at !== -1) {
    const from = at + SDD_BEGIN.length;
    const end = review.indexOf(SDD_END, from);
    if (end === -1) throw new WorkOrderError('REVIEW.md has an unterminated bro:sdd block');
    out.push(review.slice(from, end).trim());
    at = review.indexOf(SDD_BEGIN, end + SDD_END.length);
  }
  return out;
}

/** A review policy over the repo's `REVIEW.md` text and conventions. */
export function reviewPolicyOf(review: string, conventions: readonly string[] = []): ReviewPolicy {
  return { review: review.trim(), sdd: sddBlocks(review), conventions: [...conventions] };
}

/** One requirement line — an anchor the spec does not carry fails loud. */
function requirementLine(input: WorkOrderInput, anchor: string): string {
  const text = input.texts.get(anchor);
  if (text === undefined) {
    throw new WorkOrderError(`${input.spec}#${anchor} is not a requirement of the spec`);
  }
  const gloss = text === '' ? '' : ` — ${text}`;
  return `- ${input.spec}#${anchor}${gloss}`;
}

function guardLines(prePush: readonly string[]): string[] {
  if (prePush.length === 0) return [];
  return [
    '',
    '## Before every push',
    '',
    'Run these in this worktree, in order; every one must pass. Bypassing',
    'hooks (`--no-verify`) or skipping a command is forbidden:',
    '',
    ...prePush.map(cmd => `- \`${cmd}\``),
  ];
}

/** The work order — markdown the worker reads as its whole brief. */
export function workOrder(input: WorkOrderInput): string {
  const reqs =
    input.requirements.length === 0
      ? [`- (the slice names no requirement — the spec ${input.spec} is the yardstick)`]
      : input.requirements.map(r => requirementLine(input, r));
  const conventions =
    input.policy.conventions.length === 0
      ? []
      : ['', '## Conventions', '', ...input.policy.conventions.map(c => `- ${c}`)];
  const sdd =
    input.policy.sdd.length === 0 ? [] : ['', '## Spec gate', '', input.policy.sdd.join('\n\n')];
  const review =
    input.policy.review === '' ? [] : ['', '## Review policy', '', input.policy.review];
  return [
    `# ${input.task} — ${input.title}`,
    '',
    '## Requirements',
    '',
    ...reqs,
    ...sdd,
    ...conventions,
    ...guardLines(input.prePush),
    ...review,
    '',
  ].join('\n');
}
