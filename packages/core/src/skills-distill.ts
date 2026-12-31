/** BRO-69 local distillation pipeline public seam.
 *
 *  Implementation is split by stage so each inspectable state transition stays
 *  small and independently reviewable; this barrel preserves the public core
 *  API used by the CLI and BRO-69.1 lifecycle integration.
 */
export {
  APPROVED_DISTILLED_SCHEMA,
  defaultDistillStateDir,
  defaultSkillsStateDir,
  DISTILL_ARTIFACT_PROVENANCE_SCHEMA,
  DISTILL_CANDIDATE_SCHEMA,
  DISTILL_DRAFT_SCHEMA,
  DISTILL_GENERATOR_VERSION,
  DISTILL_MIN_SEQUENCE_LENGTH,
  DISTILL_MIN_SESSIONS,
  DISTILL_REVIEW_SCHEMA,
  DISTILL_WINDOW_DAYS,
  SkillDistillError,
} from './skills-distill-shared.ts';
export { validDistillCandidate } from './skills-distill-candidate.ts';
export type {
  SkillDistillCandidate,
  SkillDistillWindow,
} from './skills-distill-candidate.ts';
export {
  observeSkillCandidates,
  runDistillObserve,
} from './skills-distill-observe.ts';
export type { DistillObserveOptions } from './skills-distill-observe.ts';
export { runDistillDocument } from './skills-distill-document.ts';
export type { DistillStageOptions } from './skills-distill-document.ts';
export { runDistillWrap } from './skills-distill-wrap.ts';
export type { WrappedDistilledArtifact } from './skills-distill-wrap.ts';
export { dedupeDistillComparisons, runDistillConverge } from './skills-distill-converge.ts';
export type {
  DistillComparisonArtifact,
  DistillConvergeOptions,
} from './skills-distill-converge.ts';
export { readDistillReviewBundle } from './skills-distill-review.ts';
export type {
  DistillConvergeOutcome,
  DistillReview,
} from './skills-distill-review.ts';
export {
  defaultApprovedDistilledPath,
  readApprovedDistilledStore,
} from './skills-distill-approval-store.ts';
export type {
  ApprovedDistilledStore,
  DistilledApprovalRecord,
} from './skills-distill-approval-store.ts';
export { writeDistilledApproval } from './skills-distill-approval.ts';
export type { WriteDistilledApprovalOptions } from './skills-distill-approval.ts';
