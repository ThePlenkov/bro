/**
 * mirror-selection — BRO-72's deterministic opt-in predicate. Selection is a
 * pure function of the canonical subject plus the queue's projection-tracking
 * fact. It never consults bd, GitHub, config, or process state.
 */
import type { MirrorWorkItemV1 } from './mirror-event.ts';

export const MIRROR_LEAF_LABEL = 'mirror:github';
export const MIRROR_SUBTREE_LABEL = 'mirror:github-tree';

export type MirrorSelectionBasis =
  'sticky' | 'structural' | 'leaf-label' | 'subtree-root' | 'subtree-ancestor';

export interface MirrorSelectionOptions {
  /** Defaults to `mirror:github`. */
  leafLabel?: string;
  /** Defaults to `mirror:github-tree`. */
  subtreeLabel?: string;
  /** True only after projection has created/verified the remote issue. */
  tracked?: boolean;
}

export interface MirrorSelectionDecision {
  selected: boolean;
  /** Fixed-contract order, never input-label order. */
  bases: MirrorSelectionBasis[];
  /** The item that roots the matching subtree opt-in, when one applies. */
  subtreeRootId?: string;
}

interface DirectSelectionRule {
  basis: Exclude<MirrorSelectionBasis, 'sticky' | 'subtree-ancestor'>;
  matches: (item: MirrorWorkItemV1, labels: RequiredSelectionLabels) => boolean;
}

interface RequiredSelectionLabels {
  leafLabel: string;
  subtreeLabel: string;
}

function labelsFrom(options: MirrorSelectionOptions): RequiredSelectionLabels {
  return {
    leafLabel: options.leafLabel ?? MIRROR_LEAF_LABEL,
    subtreeLabel: options.subtreeLabel ?? MIRROR_SUBTREE_LABEL,
  };
}

const DIRECT_RULES: readonly DirectSelectionRule[] = [
  {
    basis: 'structural',
    matches: item => item.structural,
  },
  {
    basis: 'leaf-label',
    matches: (item, labels) => item.labels.includes(labels.leafLabel),
  },
  {
    basis: 'subtree-root',
    matches: (item, labels) => item.labels.includes(labels.subtreeLabel),
  },
];

/** `ancestors[0]` is the immediate parent and the array ascends toward the
 *  root, so the first subtree label encountered is the nearest opt-in root.
 *  That semantic order is intentional; it is not re-sorted. */
function nearestSubtreeAncestor(item: MirrorWorkItemV1, subtreeLabel: string): string | undefined {
  return item.ancestors.find(ancestor => ancestor.labels.includes(subtreeLabel))?.id;
}

function directBases(
  item: MirrorWorkItemV1,
  labels: RequiredSelectionLabels
): {
  bases: MirrorSelectionBasis[];
  subtreeRootId?: string;
} {
  const bases: MirrorSelectionBasis[] = DIRECT_RULES.filter(rule => rule.matches(item, labels)).map(
    rule => rule.basis
  );
  const selfRoot = bases.includes('subtree-root') ? item.id : undefined;
  const ancestorRoot = nearestSubtreeAncestor(item, labels.subtreeLabel);
  if (ancestorRoot !== undefined) bases.push('subtree-ancestor');
  return { bases, subtreeRootId: selfRoot ?? ancestorRoot };
}

/** Evaluate BRO-72 selection. Ephemeral items are never newly selected, but
 *  projection tracking is sticky: once `tracked` is true, label removal,
 *  closure, and even a later ephemeral flag do not unselect the item; only a
 *  backend delete may end that tracking in the queue state. */
export function evaluateMirrorSelection(
  item: MirrorWorkItemV1,
  options: MirrorSelectionOptions = {}
): MirrorSelectionDecision {
  if (options.tracked === true) {
    return { selected: true, bases: ['sticky'] };
  }
  if (item.ephemeral) {
    return { selected: false, bases: [] };
  }
  const direct = directBases(item, labelsFrom(options));
  return {
    selected: direct.bases.length > 0,
    bases: direct.bases,
    ...(direct.subtreeRootId === undefined ? {} : { subtreeRootId: direct.subtreeRootId }),
  };
}

export function isMirrorSelected(
  item: MirrorWorkItemV1,
  options: MirrorSelectionOptions = {}
): boolean {
  return evaluateMirrorSelection(item, options).selected;
}
