import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ioReadText, ioWritePrivateTextAtomic } from './io.ts';
import {
  FileMirrorGitHubProjectionStore,
  MirrorGitHubProjectionStateError,
  mirrorGitHubProjectionStatePath,
  mirrorProjectionItem,
  upsertMirrorProjectionItem,
} from './mirror-github-state.ts';
import { mirrorStateKey } from './mirror-test-utils.ts';
import { tmpDir } from './testtmp.ts';

function projectionPair() {
  const dir = tmpDir('bro-mirror-projection-');
  const key = mirrorStateKey();
  const path = mirrorGitHubProjectionStatePath(dir, key);
  return { dir, key, path };
}

test('projection state path is digest-addressed separately from the event queue', () => {
  const { dir, path } = projectionPair();
  assert.match(path, /mirror\/[0-9a-f]{64}\.projection\.json$/);
  assert.equal(path.startsWith(dir), true);
});

test('remote identity and desired relationship facts survive file-store replacement', () => {
  const { key, path } = projectionPair();
  const first = new FileMirrorGitHubProjectionStore({ path, key });
  first.mutate(state => {
    const item = upsertMirrorProjectionItem(state, 'bd-1');
    item.issueId = 1000;
    item.issueNumber = 42;
    item.nodeId = 'I_node';
    item.projectItemId = 'PVTI_item';
    item.desiredParentId = null;
    item.desiredBlockedBy = ['bd-0'];
    item.lastSuccessSequence = '9007199254740993';
    return { state, value: undefined };
  });

  const reopened = new FileMirrorGitHubProjectionStore({ path, key });
  const item = mirrorProjectionItem(reopened.readState(), 'bd-1');
  assert.equal(item?.issueId, 1000);
  assert.equal(item?.issueNumber, 42);
  assert.equal(item?.nodeId, 'I_node');
  assert.equal(item?.projectItemId, 'PVTI_item');
  assert.deepEqual(item?.desiredBlockedBy, ['bd-0']);
  assert.equal(item?.lastSuccessSequence, '9007199254740993');
});

test('malformed projection bytes fail loudly instead of recovering by dropping mappings', () => {
  const { key, path } = projectionPair();
  ioWritePrivateTextAtomic({ path, content: '{"stateVersion":2}\n' });
  const store = new FileMirrorGitHubProjectionStore({ path, key });
  assert.throws(() => store.readState(), MirrorGitHubProjectionStateError);
});

test('noncanonical projection item byte order is corruption, not silent repair', () => {
  const { key, path } = projectionPair();
  const state = {
    stateVersion: 1,
    key,
    items: [
      { backendId: 'z', desiredBlockedBy: [], omittedBlockedBy: [] },
      { backendId: 'a', desiredBlockedBy: [], omittedBlockedBy: [] },
    ],
    omissions: [],
  };
  ioWritePrivateTextAtomic({ path, content: `${JSON.stringify(state)}\n` });
  const store = new FileMirrorGitHubProjectionStore({ path, key });
  assert.throws(
    () => store.readState(),
    error =>
      error instanceof MirrorGitHubProjectionStateError &&
      error.issues.some(issue => issue.message === 'must be in UTF-8 byte order')
  );
});

test('serialized projection state is canonical JSON for deterministic durable checkpoints', () => {
  const { key, path } = projectionPair();
  const store = new FileMirrorGitHubProjectionStore({ path, key });
  store.mutate(state => ({ state, value: undefined }));
  const text = ioReadText(path);
  assert.equal(text.endsWith('\n'), true);
  assert.deepEqual(JSON.parse(text), {
    stateVersion: 1,
    key,
    items: [],
    omissions: [],
  });
});
