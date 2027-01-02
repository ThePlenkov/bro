/**
 * Compatibility surface for the debt model — the canonical definitions
 * live in ./core/model.ts so non-bro tooling can consume them without
 * bro's config, store, or beads machinery.
 */
export type {
  AuthorPolicy,
  DebtNeeds,
  DebtPriority,
  DebtRecord,
  DebtStatus,
  DebtSummary,
  LedgerOverlay,
} from './core/model.ts';
