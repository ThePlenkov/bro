/**
 * Compatibility projections for the pre-route-table configuration faces.
 *
 * These are deliberately projections, not migrations: callers keep reading
 * fleet.routing (and its error vocabulary), while the spawn path can use the
 * same resolver as an explicit TOML table.
 */
import type { RoutingTable } from '@broject/core';
import type { RouteTable } from './types.ts';

/** Project provider-first fleet classes into the route-table shape.
 *
 * `default` is a catch-all because that is what fleet class resolution means
 * when a bead has no class label. Other classes retain their exact label
 * match. The chain is copied so the compatibility view cannot mutate config.
 */
export function fleetRoutingTable(routing: RoutingTable): RouteTable {
  return {
    kind: 'route',
    version: 1,
    routes: Object.entries(routing).map(([name, row]) => ({
      name,
      match: name === 'default' ? {} : { type: name },
      chain: row.chain.map(entry => ({ ...entry })),
      ...(row.onWall === undefined ? {} : { onWall: row.onWall }),
    })),
  };
}
