import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export const SDD_BEGIN = '<!-- BEGIN bro:sdd -->';
export const SDD_END = '<!-- END bro:sdd -->';

const MANAGED_SDD = `${SDD_BEGIN}
## SDD gate — the spec is the product yardstick

- A behavior change in code owned by a spec without editing that spec
  (or its relevant part) in the same diff is **critical**, unless the PR
  states \`spec unchanged: <reason>\` and review confirms a refactor or
  no-behavior fix. Touching unrelated spec text does not satisfy the gate.
- Code that no spec owns is **major**. Owns-based rules activate once
  \`owns\` metadata exists; until then judge ownership from spec Owns/scope
  sections, reporting incomplete coverage rather than treating absent
  metadata as proof of coverage.
- Code ↔ spec divergence in either direction is **critical**. The PR
  must state which side is wrong and fix the other. A declared spec-ahead
  increment is permissible only with an open linked change bead covering
  the unimplemented behavior; otherwise it is a defect. Code-ahead is
  always a defect. Spec touches and commit timestamps are not proof of
  conformance.
- A spec contradicting another spec is **major**; reconcile the product
  contract, do not silently pick the convenient document.
- Specs describe the enduring product; beads describe changes. Bead
  closure never archives a spec. Removal is a product lifecycle change
  (\`removed\`), with provenance retained in git.
${SDD_END}`;

export type ReviewSddPlan = {
  snapshot: string;
  content: string;
  changed: boolean;
};

type MarkerPositions = {
  begin: number;
  end: number;
};

function markerPositions(content: string): MarkerPositions | null {
  const begin = content.indexOf(SDD_BEGIN);
  const end = content.indexOf(SDD_END);
  if (begin === -1 && end === -1) {
    return null;
  }
  if (begin === -1 || end === -1) {
    throwInvalidMarkers();
  }
  if (hasDuplicateMarker(content, SDD_BEGIN, begin) || hasDuplicateMarker(content, SDD_END, end)) {
    throwInvalidMarkers();
  }
  if (end < begin) {
    throwInvalidMarkers();
  }
  return { begin, end };
}

function hasDuplicateMarker(content: string, marker: string, position: number): boolean {
  return content.slice(position + marker.length).includes(marker);
}

function throwInvalidMarkers(): never {
  throw new Error(
    'REVIEW.md has duplicate or unbalanced bro:sdd markers; remove the extra markers and rerun `bro spec init`'
  );
}

/** Compute the only write allowed by `bro spec init`. */
export function planReviewSddBlock(snapshot: string): ReviewSddPlan {
  const positions = markerPositions(snapshot);
  let content: string;
  if (positions === null) {
    const separator = snapshot.length > 0 && !snapshot.endsWith('\n') ? '\n' : '';
    content = `${snapshot}${separator}${MANAGED_SDD}\n`;
  } else {
    content = `${snapshot.slice(0, positions.begin)}${MANAGED_SDD}${snapshot.slice(
      positions.end + SDD_END.length
    )}`;
  }
  return { snapshot, content, changed: content !== snapshot };
}

/** Apply a plan only to the exact file content it was computed from. */
export function applyReviewSddPlan(current: string, plan: ReviewSddPlan): string {
  if (current !== plan.snapshot) {
    throw new Error(
      'REVIEW.md changed after the managed SDD block was planned; rerun `bro spec init`'
    );
  }
  return plan.content;
}

export function installReviewSddBlock(path: string): ReviewSddPlan {
  const snapshot = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const plan = planReviewSddBlock(snapshot);
  if (plan.changed) writeFileSync(path, plan.content);
  return plan;
}
