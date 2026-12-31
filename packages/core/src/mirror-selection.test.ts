import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateMirrorSelection,
  isMirrorSelected,
  MIRROR_LEAF_LABEL,
  MIRROR_SUBTREE_LABEL,
} from './mirror-selection.ts';
import { mirrorWorkItem } from './mirror-test-utils.ts';

test('ordinary non-ephemeral leaf work is not selected by default', () => {
  assert.equal(isMirrorSelected(mirrorWorkItem()), false);
  assert.deepEqual(evaluateMirrorSelection(mirrorWorkItem()), { selected: false, bases: [] });
});

test('structural and leaf-label selection are independent opt-ins', () => {
  assert.deepEqual(evaluateMirrorSelection(mirrorWorkItem({ structural: true })), {
    selected: true,
    bases: ['structural'],
  });
  assert.deepEqual(evaluateMirrorSelection(mirrorWorkItem({ labels: [MIRROR_LEAF_LABEL] })), {
    selected: true,
    bases: ['leaf-label'],
  });
  assert.deepEqual(
    evaluateMirrorSelection(mirrorWorkItem({ structural: true, labels: [MIRROR_LEAF_LABEL] })),
    { selected: true, bases: ['structural', 'leaf-label'] }
  );
});

test('subtree label selects its root and descendants through canonical ancestry', () => {
  const root = mirrorWorkItem({ id: 'root', labels: [MIRROR_SUBTREE_LABEL] });
  assert.deepEqual(evaluateMirrorSelection(root), {
    selected: true,
    bases: ['subtree-root'],
    subtreeRootId: 'root',
  });
  const descendant = mirrorWorkItem({
    id: 'child',
    parentId: 'parent',
    ancestors: [
      { id: 'parent', issueType: 'task', structural: false, labels: [] },
      { id: 'root', issueType: 'epic', structural: true, labels: [MIRROR_SUBTREE_LABEL] },
    ],
  });
  assert.deepEqual(evaluateMirrorSelection(descendant), {
    selected: true,
    bases: ['subtree-ancestor'],
    subtreeRootId: 'root',
  });
});

test('nearest subtree ancestor wins without sorting or depending on label order', () => {
  const item = mirrorWorkItem({
    id: 'child',
    parentId: 'near',
    labels: ['z-other', 'a-other'],
    ancestors: [
      { id: 'near', issueType: 'epic', structural: true, labels: ['x', MIRROR_SUBTREE_LABEL] },
      { id: 'far', issueType: 'epic', structural: true, labels: [MIRROR_SUBTREE_LABEL, 'x'] },
    ],
  });
  const reordered = mirrorWorkItem({
    id: 'child',
    parentId: 'near',
    labels: ['a-other', 'z-other'],
    ancestors: item.ancestors,
  });
  const expected = {
    selected: true,
    bases: ['subtree-ancestor'],
    subtreeRootId: 'near',
  };
  assert.deepEqual(evaluateMirrorSelection(item), expected);
  assert.deepEqual(evaluateMirrorSelection(reordered), expected);
});

test('ephemeral items are never newly selected even when structural or labeled', () => {
  const item = mirrorWorkItem({
    ephemeral: true,
    structural: true,
    labels: [MIRROR_LEAF_LABEL, MIRROR_SUBTREE_LABEL],
  });
  assert.deepEqual(evaluateMirrorSelection(item), { selected: false, bases: [] });
});

test('tracking is sticky and dominates label removal, closure-shaped status, and ephemerality', () => {
  const item = mirrorWorkItem({ ephemeral: true, status: 'closed' });
  assert.deepEqual(evaluateMirrorSelection(item, { tracked: true }), {
    selected: true,
    bases: ['sticky'],
  });
});

test('custom leaf and subtree labels replace the defaults as complete configuration values', () => {
  const item = mirrorWorkItem({ labels: ['mine', 'mine-tree'] });
  assert.equal(isMirrorSelected(item, { leafLabel: 'mine' }), true);
  assert.equal(isMirrorSelected(item, { leafLabel: 'other', subtreeLabel: 'mine-tree' }), true);
  assert.equal(isMirrorSelected(item, { leafLabel: 'other', subtreeLabel: 'other-tree' }), false);
});
