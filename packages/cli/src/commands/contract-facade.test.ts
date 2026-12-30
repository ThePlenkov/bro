/** Facade metadata is part of the machine contract, not prose. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BroPlugin } from '@broject/core';
import { pluginExportProblem } from '../plugins.ts';
import { buildDump } from './contract.ts';

function plugin(overrides: Partial<BroPlugin>): BroPlugin {
  return { name: 'x', summary: 'x', run: () => {}, ...overrides };
}

test('buildDump serializes facade only when declared', () => {
  const dump = buildDump(
    [
      plugin({ name: 'wtf', facade: true, aliasOf: 'retrospect capture' }),
      plugin({ name: 'unwind', aliasOf: 'drill up', argvPrefix: ['up'] }),
    ],
    []
  );
  assert.equal(dump.commands.wtf?.facade, true);
  assert.equal(dump.commands.unwind?.facade, undefined);
});

test('external plugin validation accepts true facade and rejects non-true values', () => {
  assert.equal(pluginExportProblem(plugin({ name: 'x', facade: true })), undefined);
  assert.match(
    pluginExportProblem(plugin({ name: 'x', facade: false as never })) ?? '',
    /"facade" must be true when present/
  );
});
