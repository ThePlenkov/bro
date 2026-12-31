/** Shared slot-contract fixtures for resolution-adjacent tests. */
import type { QuerySlotContract } from './slot-contract.ts';

export const TEST_QUERY_CONTRACT: QuerySlotContract = {
  shape: 'query',
  id: '@broject/search.provider',
  semver: '2.1.0',
  supportedModes: ['single', 'multi'],
  shimMajors: [1],
  merge: 'tagged-union',
  timeoutMs: 1000,
  onError: 'fail-open-with-provenance',
};
