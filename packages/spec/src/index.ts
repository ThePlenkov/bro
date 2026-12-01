export { hasSpecDoc, specConnector } from './spec-connector.ts';
export {
  findSpec,
  hasSpecFile,
  indexSpecDir,
  repoRoot,
  specDirAbs,
  specFilePath,
  specScope,
  validBeadId,
} from './legacy.ts';
export type { ResolvedSpec } from './legacy.ts';
export { nativeStatuses, resolveNativeStatus } from './status.ts';
export type { NativeStatusBead, NativeStatusOptions } from './status.ts';
export { assessConformance, conformanceEvidenceSchema } from './conformance.ts';
export type { ConformanceEvidence, ConformanceFinding, ConformanceResult } from './conformance.ts';
export {
  KEY_ID,
  LEGACY_ID,
  allocateKey,
  nativeFrontmatterSchema,
  nativeJsonSchema,
  nativeTemplate,
  parseNativeSpec,
  renderNativeTemplate,
  resolveNativeSpec,
  transitionNativeLifecycle,
  validateNativeCatalog,
  validateNativeSpec,
} from './native-schema.ts';
export type {
  NativeCatalogItem,
  NativeCatalogHistory,
  NativeLifecycle,
  NativeLocation,
  NativeSpec,
  NativeSpecConfig,
  NativeTemplate,
} from './native-schema.ts';
export { lintNativeSpecs, lintSpecs } from './lint.ts';
export type { SpecLintFinding, SpecLintOptions, SpecLintResult } from './lint.ts';
export {
  applyReviewSddPlan,
  installReviewSddBlock,
  planReviewSddBlock,
  SDD_BEGIN,
  SDD_END,
} from './review-policy.ts';
export type { ReviewSddPlan } from './review-policy.ts';
