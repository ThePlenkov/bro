/**
 * `/bro` argument completion — position semantics plus the drift proof:
 * the vocabulary is a pure read of the CLI contract, never a second
 * hand-maintained command list.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BRO_COMPLETION_CONTRACT_JSON } from './completion-contract.ts';
import {
  BRO_COMPLETION_CONTRACT,
  broArgumentCompletions,
  completeBroArguments,
  type CliCompletionContract,
} from './completions.ts';

function fixture(): CliCompletionContract {
  return {
    groups: {
      review: { summary: 'review things', members: ['act', 'debt', 'hidden'] },
      pipeline: { summary: 'pipeline group', members: ['ship', 'pipeline'] },
      empty: { summary: 'empty group', members: [] },
    },
    commands: {
      act: {
        summary: 'open-PR loop',
        hidden: false,
        spellings: ['act', 'review act'],
        contract: { subs: { status: {}, threads: {}, resolve: {} } },
      },
      debt: {
        summary: 'review-debt pipeline',
        hidden: false,
        spellings: ['debt', 'review debt'],
      },
      hidden: {
        summary: 'internal plumbing',
        hidden: true,
        spellings: ['hidden', 'review hidden'],
      },
      ship: {
        summary: 'ship a PR',
        hidden: false,
        spellings: ['ship', 'pipeline ship'],
      },
      pipeline: {
        summary: 'pipeline surface',
        hidden: false,
        spellings: ['pipeline'],
        contract: { subs: { run: {}, accept: {} } },
      },
      solo: {
        summary: 'ungrouped verb',
        hidden: false,
        spellings: ['solo'],
      },
    },
  };
}

test('position 1: an empty token stays null so bare /bro submits', () => {
  assert.equal(completeBroArguments(fixture(), ''), null);
});

test('position 1: verbs and groups filter by prefix', () => {
  const items = completeBroArguments(fixture(), 'a');
  assert.ok(items !== null);
  assert.deepEqual(
    items.map(i => i.label),
    ['act']
  );
  assert.equal(items[0]?.value, 'act');
  assert.equal(items[0]?.description, 'open-PR loop');
});

test('position 1: a group shows its contract summary', () => {
  const items = completeBroArguments(fixture(), 'review');
  const group = items?.find(i => i.label === 'review');
  assert.equal(group?.value, 'review');
  assert.equal(group?.description, 'review things');
});

test('position 1: hidden commands are not completion material', () => {
  const items = completeBroArguments(fixture(), 'h');
  assert.deepEqual(items, []);
});

function assertItems(
  prefix: string,
  expected: { labels: readonly string[]; values: readonly string[] }
): void {
  const items = completeBroArguments(fixture(), prefix);
  assert.ok(items !== null);
  assert.deepEqual(
    items.map(i => i.label),
    [...expected.labels]
  );
  assert.deepEqual(
    items.map(i => i.value),
    [...expected.values]
  );
}

test('position 2 after a group: visible members, head carried into value', () => {
  assertItems('review ', {
    labels: ['act', 'debt'],
    values: ['review act', 'review debt'],
  });
});

test('position 2 after a verb: contract subcommands, filtered', () => {
  const items = completeBroArguments(fixture(), 'act st');
  assert.ok(items !== null);
  assert.deepEqual(
    items.map(i => i.label),
    ['status']
  );
  assert.equal(items[0]?.value, 'act status');
});

test('position 2 after a verb: empty token opens the contract sub list', () => {
  const items = completeBroArguments(fixture(), 'act ');
  assert.ok(items !== null);
  assert.deepEqual(
    items.map(i => i.label),
    ['status', 'threads', 'resolve']
  );
});

test('position 2 after a group host merges members with the host verb subs', () => {
  assertItems('pipeline ', {
    labels: ['ship', 'run', 'accept'],
    values: ['pipeline ship', 'pipeline run', 'pipeline accept'],
  });
});

test('position 3 after a grouped verb completes that verb contract subs', () => {
  const filtered = completeBroArguments(fixture(), 'review act st');
  assert.deepEqual(
    filtered?.map(i => i.value),
    ['review act status']
  );
  const all = completeBroArguments(fixture(), 'review act ');
  assert.deepEqual(
    all?.map(i => i.label),
    ['status', 'threads', 'resolve']
  );
});

test('position 3+ is never guessed', () => {
  assert.equal(completeBroArguments(fixture(), 'act status '), null);
  assert.equal(completeBroArguments(fixture(), 'review act --json'), null);
});

test('flags are not completion material', () => {
  assert.equal(completeBroArguments(fixture(), '-'), null);
  assert.equal(completeBroArguments(fixture(), '--js'), null);
  assert.equal(completeBroArguments(fixture(), 'act --'), null);
});

test('quotes are the handler business, never shredded', () => {
  assert.equal(completeBroArguments(fixture(), '"a'), null);
  assert.equal(completeBroArguments(fixture(), "act 'st"), null);
});

test('an unknown head yields nothing, not a guess', () => {
  assert.equal(completeBroArguments(fixture(), 'bogus '), null);
  assert.deepEqual(completeBroArguments(fixture(), 'bogus'), []);
});

test('drift proof: a mutated contract, not a hardcoded list, drives completion', () => {
  const contract = fixture();
  contract.groups = {
    ...contract.groups,
    zeta: { summary: 'zeta group', members: ['zebra'] },
  };
  contract.commands = {
    ...contract.commands,
    zebra: {
      summary: 'added after the adapter shipped',
      hidden: false,
      spellings: ['zebra', 'zeta zebra'],
      contract: { subs: { zoom: {} } },
    },
  };

  assert.ok(
    completeBroArguments(contract, 'ze')?.some(i => i.value === 'zebra'),
    'a new flat verb completes'
  );
  assert.ok(
    completeBroArguments(contract, 'zeta ')?.some(i => i.value === 'zeta zebra'),
    'a new group member completes'
  );
  assert.deepEqual(
    completeBroArguments(contract, 'zebra z')?.map(i => i.value),
    ['zebra zoom'],
    'a new verb subcommand completes'
  );
});

test('the live cli contract completes current verbs, group members, and subs', () => {
  assert.ok(
    broArgumentCompletions('review ')?.some(i => i.value === 'review act'),
    'review act comes from contract/cli.json spellings'
  );
  assert.ok(
    broArgumentCompletions('act st')?.some(i => i.value === 'act status'),
    'act status comes from contract/cli.json contract.subs'
  );
  assert.equal(
    typeof BRO_COMPLETION_CONTRACT.commands?.act?.summary,
    'string',
    'the live contract is embedded for the adapter bundle'
  );
});

test('plan completions preserve usage placeholders and show an ask selector', () => {
  const items = broArgumentCompletions('plan ');
  assert.match(items?.find(item => item.value === 'plan ask')?.description ?? '', /--role search/);
  assert.match(items?.find(item => item.value === 'plan query')?.description ?? '', /<plan\.toml>/);
  assert.equal(BRO_COMPLETION_CONTRACT_JSON.includes('<'), false);
});
