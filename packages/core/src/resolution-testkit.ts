/** Shared resolution fixture constructors. Keeping the factories here lets
 *  the large resolution matrix split by concern without copying trust,
 *  ordering, or lockfile fixture setup into each suite. */
import assert from 'node:assert/strict';
import type { EventSlotContract } from './slot-contract.ts';
import {
  type ResolutionPlugin,
  SetupResolutionError,
  type SetupResolutionInput,
} from './resolution.ts';
import { TEST_QUERY_CONTRACT as QUERY } from './test-contracts.ts';
import { makeTestTree } from './test-tree.ts';

export const TEST_EVENT_CONTRACT: EventSlotContract = {
  shape: 'event',
  id: '@broject/event.command.pre',
  semver: '1.0.0',
  supportedModes: ['multi'],
  phases: ['validate', 'transform', 'observe'],
  maxReentrancyDepth: 0,
  timeoutMs: 100,
};

export function makeResolutionArtifact(
  name: string,
  files: Record<string, string> = { 'index.js': 'export {}\n' }
): {
  path: string;
  treeHash: string;
} {
  return makeTestTree('bro-resolution-', name, files);
}

export function resolutionTestPlugin(
  ref: string,
  slot: string,
  semver = '^2',
  options: {
    origin?: ResolutionPlugin['origin'];
    phases?: ('validate' | 'transform' | 'observe')[];
  } = {}
): ResolutionPlugin {
  const artifact = makeResolutionArtifact(ref.slice(1).replace('/', '-'));
  const origin = options.origin ?? {
    type: 'file',
    path: artifact.path,
    treeHash: artifact.treeHash,
  };
  return {
    ref,
    version: '1.0.0',
    origin,
    implements: [
      { slot, semver, ...(options.phases === undefined ? {} : { phases: options.phases }) },
    ],
  };
}

export function resolutionInput(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: '0.3.4', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

export function activeQueryInput(p: ResolutionPlugin): SetupResolutionInput {
  return resolutionInput({
    contracts: [QUERY],
    plugins: [p],
    slots: { [QUERY.id]: { mode: 'multi', active: [p.ref] } },
  });
}

export function distilledPlugin(
  ref: string,
  artifact: { path: string; treeHash: string }
): ResolutionPlugin {
  return resolutionTestPlugin(ref, QUERY.id, '^2', {
    origin: { type: 'distilled', path: artifact.path, treeHash: artifact.treeHash },
  });
}

export function resolutionErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError, `expected SetupResolutionError, got ${err}`);
    return err.diagnostics[0]?.code ?? '';
  }
  assert.fail('expected resolution to fail');
}

export const passingVerifier = { verifyVerifiedSignature: () => ({ ok: true }) as const };
