import { strict as assert } from 'node:assert';
import test from 'node:test';
import { fleetRoutingTable } from './legacy.ts';

test('fleet.routing projects to routes without mutating the compatibility config', () => {
  const routing = {
    default: { chain: [{ provider: 'devin', model: 'swe' }], onWall: 'fallthrough' as const },
    review: { chain: [{ provider: 'kilo', model: 'opus' }] },
  };
  const table = fleetRoutingTable(routing);

  assert.deepEqual(table.routes, [
    {
      name: 'default',
      match: {},
      chain: [{ provider: 'devin', model: 'swe' }],
      onWall: 'fallthrough',
    },
    {
      name: 'review',
      match: { type: 'review' },
      chain: [{ provider: 'kilo', model: 'opus' }],
    },
  ]);
  assert.notEqual(table.routes[0]?.chain, routing.default.chain);
  assert.deepEqual(routing.default.chain, [{ provider: 'devin', model: 'swe' }]);
});
