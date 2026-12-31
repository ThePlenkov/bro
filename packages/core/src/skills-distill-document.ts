/** Stage 2 model-free documentation and the draft validation consumed by
 *  wrap. Generated steps cite evidence; human judgment is explicit. */
import { join } from 'node:path';
import {
  ioEnsurePrivateDirectory,
  ioReadRegularFileBytes,
  ioWritePrivateTextAtomic,
} from './io.ts';
import { readCandidate, type SkillDistillCandidate } from './skills-distill-candidate.ts';
import {
  canonicalRecord,
  DISTILL_DRAFT_SCHEMA,
  DISTILL_GENERATOR_VERSION,
  distillRoot,
  fail,
  isObject,
  own,
  readJsonFile,
  SHA256_HEX,
  stringArray,
  UTF8,
} from './skills-distill-shared.ts';
import { validateSkillDescriptor, type SkillDescriptor } from './skills-lifecycle.ts';

function skillSummary(candidate: SkillDistillCandidate): string {
  const sequence = candidate.sequence.join(' → ');
  const summary = `Distilled workflow: ${sequence}`;
  return [...summary].length <= 120
    ? summary
    : `Distilled workflow candidate ${candidate.id.slice(0, 12)}`;
}

function skillIdForCandidate(candidate: SkillDistillCandidate): string {
  return `@distilled/candidate-${candidate.id.slice(0, 12)}`;
}

function evidenceCitation(candidate: SkillDistillCandidate): string {
  return candidate.evidenceRefs.join(', ');
}

function draftInstructions(candidate: SkillDistillCandidate): string {
  const lines = [
    `# Distilled workflow candidate ${candidate.id}`,
    '',
    'This draft was generated locally from observed command telemetry. Review every step before wrapping or approval.',
    '',
    '## Operational steps',
    ...candidate.sequence.map(
      (command, index) =>
        `${index + 1}. Run \`${command}\` (evidence: ${evidenceCitation(candidate)})`
    ),
    '',
    '## Human review',
    '',
    '- Confirm that this workflow is useful, safe, and worth vocabulary growth (human-added).',
    '- Edit or reject steps that do not reflect the intended operational contract (human-added).',
    '',
  ];
  return `${lines.join('\n')}\n`;
}

function draftDescriptor(candidate: SkillDistillCandidate): SkillDescriptor {
  return {
    id: skillIdForCandidate(candidate),
    version: '0.1.0',
    summary: skillSummary(candidate),
    instructions: 'instructions.md',
    requires: [],
    lifecycle: { status: 'distilled', evidenceRefs: candidate.evidenceRefs },
  };
}

function draftProvenance(candidate: SkillDistillCandidate) {
  return {
    schema: DISTILL_DRAFT_SCHEMA,
    candidateId: candidate.id,
    evidenceRefs: candidate.evidenceRefs,
    generationInputs: { sequence: candidate.sequence, window: candidate.window },
    generatorVersion: DISTILL_GENERATOR_VERSION,
    // command_observed carries spellings and outcomes only in v1. Rows therefore
    // contain no facade-use fact to derive; treating the workflow as facade-free
    // is data-driven, while any future undetermined facade use must reject here.
    facadeUse: [],
  };
}

export interface DistillStageOptions {
  stateDir?: string;
  now?: string;
}

/** Stage 2: write a deterministic, model-free draft. Every generated
 *  operational step cites telemetry evidence; judgment prompts are explicitly
 *  marked human-added. */
export function runDistillDocument(
  candidateId: string,
  options: DistillStageOptions = {}
): { directory: string; descriptor: SkillDescriptor } {
  const root = distillRoot(options.stateDir);
  const candidate = readCandidate(root, candidateId);
  const directory = join(root, 'drafts', candidateId);
  ioEnsurePrivateDirectory(directory);
  const descriptor = draftDescriptor(candidate);
  ioWritePrivateTextAtomic({
    path: join(directory, 'instructions.md'),
    content: draftInstructions(candidate),
  });
  ioWritePrivateTextAtomic({
    path: join(directory, 'descriptor.json'),
    content: canonicalRecord(descriptor),
  });
  ioWritePrivateTextAtomic({
    path: join(directory, 'draft.provenance.json'),
    content: canonicalRecord(draftProvenance(candidate)),
  });
  return { directory, descriptor };
}

export interface DraftInput {
  directory: string;
  descriptor: SkillDescriptor;
  instructions: Buffer;
  provenance: Record<string, unknown>;
}

function numberedStep(line: string): boolean {
  return /^\d+\. /.test(line.trimStart());
}

function operationalStepsAccounted(instructions: string): boolean {
  return instructions.split('\n').every(line => {
    if (!numberedStep(line)) return true;
    return ['evidence:', 'human-added'].some(marker => line.includes(marker));
  });
}

function validDraftProvenance(
  value: unknown,
  candidateId: string
): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  if (own(value, 'schema') !== DISTILL_DRAFT_SCHEMA) return false;
  if (own(value, 'candidateId') !== candidateId) return false;
  if (!stringArray(own(value, 'evidenceRefs'))) return false;
  if (own(value, 'generatorVersion') !== DISTILL_GENERATOR_VERSION) return false;
  if (!Array.isArray(own(value, 'facadeUse'))) return false;
  return (
    own(value, 'undeterminedFacadeUse') === undefined ||
    own(value, 'undeterminedFacadeUse') === false
  );
}

function requirementMatches(requirement: unknown, descriptor: SkillDescriptor): boolean {
  if (!isObject(requirement)) return false;
  return descriptor.requires.some(
    row => row.slot === own(requirement, 'slot') && row.range === own(requirement, 'range')
  );
}

function validateFacadeRequirements(input: DraftInput): void {
  const facadeUse = own(input.provenance, 'facadeUse');
  if (!Array.isArray(facadeUse)) fail('skills.distill_draft_invalid', 'facadeUse must be an array');
  if (facadeUse.length !== input.descriptor.requires.length) {
    fail(
      'skills.distill_draft_invalid',
      'requires is not derived from determinate observed facade/capability use'
    );
  }
  if (!facadeUse.every(requirement => requirementMatches(requirement, input.descriptor))) {
    fail(
      'skills.distill_draft_invalid',
      'requires is not derived from determinate observed facade/capability use'
    );
  }
}

export function readDraft(root: string, candidateId: string): DraftInput {
  if (!SHA256_HEX.test(candidateId))
    fail('skills.distill_candidate_invalid', 'candidate id must be sha256 hex');
  const directory = join(root, 'drafts', candidateId);
  const descriptorValue = readJsonFile(join(directory, 'descriptor.json'));
  const validated = validateSkillDescriptor(descriptorValue);
  if (!validated.ok) {
    fail(
      'skills.distill_draft_invalid',
      `descriptor ${validated.failure.field} ${validated.failure.error}`
    );
  }
  if (validated.descriptor.lifecycle.status !== 'distilled') {
    fail('skills.distill_draft_invalid', 'only distilled drafts can be wrapped');
  }
  const instructionsPath = join(directory, ...validated.descriptor.instructions.split('/'));
  let instructions: Buffer;
  try {
    instructions = ioReadRegularFileBytes(instructionsPath).bytes;
  } catch {
    fail('skills.distill_draft_invalid', 'descriptor instructions are missing or unreadable');
  }
  if (!operationalStepsAccounted(UTF8.decode(instructions))) {
    fail(
      'skills.distill_draft_invalid',
      'every operational step must cite evidence or be marked human-added'
    );
  }
  const provenance = readJsonFile(join(directory, 'draft.provenance.json'));
  if (!validDraftProvenance(provenance, candidateId)) {
    fail(
      'skills.distill_draft_invalid',
      'draft provenance is missing, stale, or has undetermined facade use'
    );
  }
  const input: DraftInput = {
    directory,
    descriptor: validated.descriptor,
    instructions,
    provenance,
  };
  validateFacadeRequirements(input);
  return input;
}
