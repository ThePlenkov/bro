/** Shared fixtures for projection tests. Server endpoints and MCP tools are
 *  two projections of the same slot table, so their contract/fill/resolution
 *  fixtures deliberately come from one seam instead of drifting copies. */
import { join } from 'node:path';
import { COORDINATE_EVENTS_SLOT_CONTRACT } from './coordinate-facade.ts';
import { ioWriteText } from './io.ts';
import { resolveBroLock, type ResolutionPlugin, type SetupResolutionInput } from './resolution.ts';
import type {
  CommandSlotContract,
  EventSlotContract,
  QuerySlotContract,
  SlotMode,
} from './slot-contract.ts';
import { TASK_COMMAND_SLOT_CONTRACT, TASK_QUERY_SLOT_CONTRACT } from './task-facade.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

export const PROJECTION_COMMAND: CommandSlotContract = {
  shape: 'command',
  id: '@broject/task.command',
  semver: '1.0.0',
  supportedModes: ['single'],
  timeoutMs: 10_000,
};

export const PROJECTION_QUERY: QuerySlotContract = {
  shape: 'query',
  id: '@broject/task.query',
  semver: '1.0.0',
  supportedModes: ['single', 'multi'],
  merge: 'tagged-union',
  timeoutMs: 5_000,
  onError: 'fail-open-with-provenance',
};

export const PROJECTION_EVENT: EventSlotContract = {
  shape: 'event',
  id: '@broject/event.session.start',
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 100,
};

export function projectionLocked(active: string[], mode: SlotMode) {
  return { mode, active, disabled: [] };
}

/** The common fill matrix for projection-shape tests: command and query are
 *  filled, event is filled but must never project, one query-shaped slot is
 *  empty, and one filled slot has no registered contract. */
export function projectionFilledSlots(): Record<string, ReturnType<typeof projectionLocked>> {
  return {
    [PROJECTION_COMMAND.id]: projectionLocked(['@broject/tasks'], 'single'),
    [PROJECTION_QUERY.id]: projectionLocked(['@broject/tasks'], 'multi'),
    [PROJECTION_EVENT.id]: projectionLocked(['@broject/hooks'], 'multi'),
    '@broject/unfilled.query': projectionLocked([], 'multi'),
    '@broject/unknown.query': projectionLocked(['@broject/tasks'], 'multi'),
  };
}

/** Two query contracts plus their fills in input order; projection tests pass
 *  them forward and in reverse object order to prove output byte ordering. */
export function byteOrderingProjectionInputs(): {
  first: QuerySlotContract;
  second: QuerySlotContract;
  slots: Record<string, ReturnType<typeof projectionLocked>>;
} {
  const first = { ...PROJECTION_QUERY, id: '@broject/z.query' };
  const second = { ...PROJECTION_QUERY, id: '@broject/aa.query' };
  return {
    first,
    second,
    slots: {
      [first.id]: projectionLocked(['p'], 'multi'),
      [second.id]: projectionLocked(['p'], 'multi'),
    },
  };
}

export interface ProjectionTestImplementation {
  ref: string;
  slot: string;
  phases?: ('validate' | 'transform' | 'observe')[];
}

export function projectionArtifactPlugin(spec: ProjectionTestImplementation): ResolutionPlugin {
  const path = tmpDir(`bro-projection-plugin-${spec.ref.replaceAll('/', '-')}-`);
  ioWriteText(join(path, 'index.js'), 'export {}\n');
  return {
    ref: spec.ref,
    version: '1.0.0',
    origin: { type: 'file', path, treeHash: hashPluginTree(path).treeHash },
    implements: [
      {
        slot: spec.slot,
        semver: '^1',
        ...(spec.phases === undefined ? {} : { phases: spec.phases }),
      },
    ],
  };
}

export function projectionResolutionInput(
  overrides: Partial<SetupResolutionInput>
): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

/** Resolve the three-shape core fixture used by every transport projection:
 *  one command, one query, and one event implementation. */
export function resolveProjectionFixture(): ReturnType<typeof resolveBroLock> {
  const commandPlugin = projectionArtifactPlugin({
    ref: '@broject/task-command',
    slot: TASK_COMMAND_SLOT_CONTRACT.id,
  });
  const queryPlugin = projectionArtifactPlugin({
    ref: '@broject/task-query',
    slot: TASK_QUERY_SLOT_CONTRACT.id,
  });
  const eventPlugin = projectionArtifactPlugin({
    ref: '@broject/coordinate-events',
    slot: COORDINATE_EVENTS_SLOT_CONTRACT.id,
    phases: ['observe'],
  });
  return resolveBroLock(
    projectionResolutionInput({
      plugins: [commandPlugin, queryPlugin, eventPlugin],
      slots: {
        [TASK_COMMAND_SLOT_CONTRACT.id]: { mode: 'single', active: [commandPlugin.ref] },
        [TASK_QUERY_SLOT_CONTRACT.id]: { mode: 'multi', active: [queryPlugin.ref] },
        [COORDINATE_EVENTS_SLOT_CONTRACT.id]: { mode: 'multi', active: [eventPlugin.ref] },
      },
    })
  );
}
