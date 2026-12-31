/** BRO-69's seam between slot resolution and the skills lifecycle core.
 *  Keeping catalog collection and operator-required validation outside the
 *  BRO-63 pipeline module preserves the pipeline's single-resolution focus. */

import type { BroLock } from './bro-lock.ts';
import { type SetupDiagnostic, SetupResolutionError } from './setup-error.ts';
import {
  buildSkillIndexProjection,
  type CatalogedSkill,
  classifySkill,
  dedupeCatalogedSkills,
  readSkillCatalog,
  SKILL_CATALOG_SEMVER,
  SKILL_CATALOG_SLOT,
  SkillDuplicateError,
} from './skills-lifecycle.ts';
import type { SlotContract } from './slot-contract.ts';
import { comparePathBytes } from './tree-manifest.ts';

export interface SkillCatalogPlugin {
  ref: string;
  version: string;
  artifactPath: string;
  treeHash: string;
  input: {
    implements: { slot: string; semver: string }[];
  };
}

export interface SkillLifecycleResolutionInput {
  plugins: SkillCatalogPlugin[];
  contracts: Map<string, SlotContract>;
  slots: BroLock['slots'];
  quarantined: Set<string>;
  required?: string[];
}

/** BRO-63 v1 implementation facts are canonical caret-major declarations
 *  (`^N`), not arbitrary equivalent range spellings. The exact `^1` gate is
 *  therefore the catalog contract boundary, not a semver intersection. */
function implementsSkillCatalog(plugin: SkillCatalogPlugin): boolean {
  return plugin.input.implements.some(
    fact => fact.slot === SKILL_CATALOG_SLOT && fact.semver === SKILL_CATALOG_SEMVER
  );
}

function catalogSource(
  plugin: SkillCatalogPlugin
): Omit<CatalogedSkill, 'descriptor' | 'contribution'> {
  return {
    plugin: { ref: plugin.ref, version: plugin.version },
    artifactLocator: plugin.artifactPath,
    artifactTreeHash: plugin.treeHash,
  };
}

function duplicateFailure(err: SkillDuplicateError): never {
  const plugins = [...err.plugins].sort(comparePathBytes);
  throw new SetupResolutionError({
    code: 'skills.duplicate',
    severity: 'error',
    message: `duplicate skill id ${err.skillId}`,
    details: { skillId: err.skillId, plugins },
  });
}

/** Setup-time registration scan. It reads only the fixed static catalog
 *  descriptor of artifacts declaring `skills.catalog@^1`; instruction bodies
 *  remain untouched until explicit locked invocation. */
function collectCatalogedSkills(
  plugins: SkillCatalogPlugin[],
  quarantinedPlugins: ReadonlySet<string>
): {
  rows: CatalogedSkill[];
  diagnostics: SetupDiagnostic[];
} {
  const rows: CatalogedSkill[] = [];
  const diagnostics: SetupDiagnostic[] = [];
  const catalogPlugins = plugins
    .filter(implementsSkillCatalog)
    .sort((left, right) => comparePathBytes(left.ref, right.ref));
  for (const plugin of catalogPlugins) {
    const read = readSkillCatalog(catalogSource(plugin));
    rows.push(...read.skills);
    diagnostics.push(...read.diagnostics);
  }
  try {
    return { rows: dedupeCatalogedSkills(rows, quarantinedPlugins), diagnostics };
  } catch (err) {
    if (err instanceof SkillDuplicateError) duplicateFailure(err);
    throw err;
  }
}

function invalidDiagnosticApplies(id: string, row: SetupDiagnostic): boolean {
  if (row.code !== 'skills.invalid_descriptor') return false;
  if (row.details?.skillId === id) return true;
  // A missing or malformed catalog has no trustworthy skill id to correlate;
  // keep that catalog-level cause visible on every absent required skill.
  return row.details?.skillId === undefined;
}

function invalidDescriptorReasons(
  id: string,
  diagnostics: SetupDiagnostic[]
): Record<string, unknown>[] {
  return diagnostics
    .filter(row => invalidDiagnosticApplies(id, row))
    .map(row => ({
      code: row.code,
      ...(row.plugin === undefined ? {} : { plugin: row.plugin }),
      ...(row.details?.artifactSha256 === undefined
        ? {}
        : { artifactSha256: row.details.artifactSha256 }),
      ...(row.details?.field === undefined ? {} : { field: row.details.field }),
      ...(row.details?.error === undefined ? {} : { error: row.details.error }),
    }));
}

function absentRequiredFailure(
  id: string,
  diagnostics: SetupDiagnostic[]
): Record<string, unknown> {
  return { id, absent: true, reasons: invalidDescriptorReasons(id, diagnostics) };
}

function requiredFailure(
  id: string,
  skills: ReturnType<typeof buildSkillIndexProjection>['skills'],
  diagnostics: SetupDiagnostic[]
): Record<string, unknown>[] {
  const skill = skills.find(row => row.id === id);
  if (skill === undefined) return [absentRequiredFailure(id, diagnostics)];
  if (skill.state === 'active') return [];
  return [{ id, absent: false, reasons: skill.dormantReasons }];
}

function requiredSkillFailures(
  required: string[],
  skills: ReturnType<typeof buildSkillIndexProjection>['skills'],
  diagnostics: SetupDiagnostic[]
): Record<string, unknown>[] {
  return [...new Set(required)]
    .sort(comparePathBytes)
    .flatMap(id => requiredFailure(id, skills, diagnostics));
}

/** `skills.required` is operator law. A missing or dormant requirement is a
 *  setup error before lock emission; safe-mode commands never evaluate this
 *  policy because they never run resolution. */
function validateRequiredSkills(
  config: string[] | undefined,
  skills: ReturnType<typeof buildSkillIndexProjection>['skills'],
  diagnostics: SetupDiagnostic[]
): void {
  const required = config ?? [];
  const failures = requiredSkillFailures(required, skills, diagnostics);
  if (failures.length === 0) return;
  throw new SetupResolutionError({
    code: 'skills.required_unsatisfied',
    severity: 'error',
    message: 'required skills are absent or dormant',
    details: { required: failures },
  });
}

function skillProjection(input: SkillLifecycleResolutionInput, cataloged: CatalogedSkill[]) {
  const classified = cataloged.map(skill =>
    classifySkill({
      skill,
      contracts: input.contracts,
      slots: input.slots,
      quarantinedPlugins: input.quarantined,
    })
  );
  return buildSkillIndexProjection(classified);
}

/** Register, classify, and operator-check every skill catalog after slot
 *  resolution and trust filtering. Runtime consumes only the projection. */
export function resolveSkillLifecycle(input: SkillLifecycleResolutionInput): {
  projection: ReturnType<typeof buildSkillIndexProjection>;
  diagnostics: SetupDiagnostic[];
} {
  const cataloged = collectCatalogedSkills(input.plugins, input.quarantined);
  const projection = skillProjection(input, cataloged.rows);
  validateRequiredSkills(input.required, projection.skills, cataloged.diagnostics);
  return { projection, diagnostics: cataloged.diagnostics };
}
