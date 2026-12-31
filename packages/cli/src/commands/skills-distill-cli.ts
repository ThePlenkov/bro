/** CLI surface for BRO-69's local distillation pipeline.
 *
 *  Every stage delegates to @broject/core's inspectable state-machine
 *  operations. The CLI adds only argv parsing, human output, lockfile
 *  comparison wiring, interactive approval, and lifecycle telemetry emission.
 */
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  type DistillComparisonArtifact,
  emitSkillTelemetryEvent,
  readDistillReviewBundle,
  runDistillConverge,
  runDistillDocument,
  runDistillObserve,
  runDistillWrap,
  SkillDistillError,
  writeDistilledApproval,
} from '@broject/core';
import { flag, positionals } from './args.ts';
import { loadSkillLifecycleLock } from './skills-lifecycle.ts';

export type DistillStage = 'observe' | 'document' | 'wrap' | 'converge';

export interface DistillInvocation {
  stage: DistillStage;
  id?: string;
  json: boolean;
  root: string;
}

export interface ApproveInvocation {
  artifactSha256: string;
  root: string;
}

function usageError(message: string): never {
  console.error(`error: ${message} — see \`bro skills --help\``);
  process.exit(2);
}

function parseOptions(argv: string[]): { positional: string[]; json: boolean; root: string } {
  let positional: string[];
  let rootValue: string | undefined;
  try {
    positional = positionals(argv, new Set(['--root']), {
      boolFlags: new Set(['--json']),
      strict: true,
    });
    rootValue = flag(argv, '--root');
  } catch (err) {
    usageError(err instanceof Error ? err.message.replace(/^error: /u, '') : 'invalid options');
  }
  return {
    positional,
    json: argv.includes('--json'),
    root: resolve(rootValue ?? process.cwd()),
  };
}

/** Parse `bro skills distill ...` after the leading distill token. */
export function parseDistillInvocation(argv: string[]): DistillInvocation {
  const stage = argv.at(0);
  if (!['observe', 'document', 'wrap', 'converge'].includes(stage ?? '')) {
    usageError('distill needs observe, document, wrap, or converge');
  }
  const parsed = parseOptions(argv.slice(1));
  const id = parsed.positional.at(0);
  if (stage === 'observe') {
    if (parsed.positional.length !== 0) usageError('observe takes no positional argument');
    return { stage, json: parsed.json, root: parsed.root };
  }
  if (id === undefined || parsed.positional.length !== 1) {
    usageError(`${stage} needs exactly one id`);
  }
  return { stage: stage as DistillStage, id, json: parsed.json, root: parsed.root };
}

/** Parse `bro skills approve ...` after the leading approve token. */
function approveUsageInvalid(input: {
  positional: string[];
  json: boolean;
  artifactSha256: string | undefined;
}): boolean {
  return [input.artifactSha256 === undefined, input.positional.length !== 1, input.json].some(
    Boolean
  );
}

export function parseApproveInvocation(argv: string[]): ApproveInvocation {
  const parsed = parseOptions(argv);
  const artifactSha256 = parsed.positional.at(0);
  if (approveUsageInvalid({ ...parsed, artifactSha256 })) {
    usageError('approve needs exactly one artifact sha256 and no --json');
  }
  return { artifactSha256: artifactSha256 as string, root: parsed.root };
}

function sessionId(): string | undefined {
  const session = process.env.BRO_SESSION_ID ?? process.env.DEVIN_SESSION_ID;
  return typeof session === 'string' && session !== '' ? session : undefined;
}

function telemetry(input: Parameters<typeof emitSkillTelemetryEvent>[0]): void {
  emitSkillTelemetryEvent({ ...input, sessionId: sessionId() });
}

function output(invocation: { json: boolean }, value: unknown, human: string): void {
  if (invocation.json) console.log(JSON.stringify(value));
  else console.log(human);
  process.exitCode = 0;
}

function lockComparisons(root: string): DistillComparisonArtifact[] {
  const loaded = loadSkillLifecycleLock(root);
  if (!loaded.ok) {
    throw new SkillDistillError(
      'skills.distill_lock_invalid',
      'active/dormant comparison needs a valid current lockfile'
    );
  }
  return loaded.value.projection.skills.map(skill => ({
    path: skill.artifactLocator,
    state: skill.state,
  }));
}

function reportStageError(err: unknown): never {
  if (err instanceof SkillDistillError) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

async function runObserve(invocation: DistillInvocation): Promise<void> {
  const result = runDistillObserve();
  for (const candidate of result.candidates) {
    telemetry({ event: 'candidate_created', evidenceRef: `candidate:${candidate.id}` });
  }
  output(
    invocation,
    { schema: 'bro.skills-distill.v1', stage: 'observe', ...result },
    result.candidates.length === 0
      ? 'no distillation candidates'
      : `wrote ${result.candidates.length} candidate(s)`
  );
}

async function runDocument(invocation: DistillInvocation): Promise<void> {
  const id = invocation.id ?? usageError('document needs a candidate id');
  const result = runDistillDocument(id);
  output(
    invocation,
    { schema: 'bro.skills-distill.v1', stage: 'document', ...result },
    `draft written: ${result.directory}`
  );
}

async function runWrap(invocation: DistillInvocation): Promise<void> {
  const id = invocation.id ?? usageError('wrap needs a candidate id');
  const result = runDistillWrap({ candidateId: id });
  telemetry({ event: 'artifact_wrapped', artifactSha256: result.artifactSha256 });
  output(
    invocation,
    { schema: 'bro.skills-distill.v1', stage: 'wrap', ...result },
    `artifact quarantined: ${result.artifactSha256}`
  );
}

async function runConverge(invocation: DistillInvocation): Promise<void> {
  const id = invocation.id ?? usageError('converge needs an artifact sha256');
  const result = runDistillConverge({
    artifactSha256: id,
    comparisons: lockComparisons(invocation.root),
  });
  output(
    invocation,
    { schema: 'bro.skills-distill.v1', stage: 'converge', ...result },
    `review ${result.review.outcome}: ${result.directory}`
  );
}

/** Run one local distillation stage. No stage performs network I/O or changes
 *  project config; activation remains a later explicit operator decision. */
const STAGE_RUNNERS: Record<DistillStage, (invocation: DistillInvocation) => Promise<void>> = {
  observe: runObserve,
  document: runDocument,
  wrap: runWrap,
  converge: runConverge,
};

export async function runSkillsDistillCommand(invocation: DistillInvocation): Promise<void> {
  try {
    await STAGE_RUNNERS[invocation.stage](invocation);
  } catch (err) {
    reportStageError(err);
  }
}

function operatorIdentity(): string {
  const identity = process.env.USER ?? process.env.LOGNAME;
  return typeof identity === 'string' && identity !== '' ? identity : 'local-operator';
}

function displayReviewBundle(artifactSha256: string): void {
  const bundle = readDistillReviewBundle(artifactSha256);
  process.stdout.write(`${JSON.stringify(bundle.review, null, 2)}\n`);
  process.stdout.write(bundle.diff);
  if (!bundle.diff.endsWith('\n')) process.stdout.write('\n');
}

function requireInteractiveApproval(): void {
  if (process.stdin.isTTY !== true) {
    throw new SkillDistillError(
      'skills.approve_noninteractive',
      'non-interactive approval is forbidden; run bro skills approve in a terminal'
    );
  }
}

async function interactiveApproval(artifactSha256: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(
      `Approve exact artifact ${artifactSha256}? Type "approve" to confirm: `
    );
    return ['approve', 'yes'].includes(answer.trim().toLowerCase());
  } finally {
    rl.close();
  }
}

/** Human approval seam. The converge bundle and diff are displayed before the
 *  affirmative prompt; a negative or empty answer writes nothing. */
export async function runSkillsApproveCommand(invocation: ApproveInvocation): Promise<void> {
  try {
    requireInteractiveApproval();
    displayReviewBundle(invocation.artifactSha256);
    if (!(await interactiveApproval(invocation.artifactSha256))) {
      console.error('approval aborted; no approval written');
      process.exitCode = 1;
      return;
    }
    const written = writeDistilledApproval({
      artifactSha256: invocation.artifactSha256,
      approvedBy: operatorIdentity(),
    });
    telemetry({ event: 'artifact_approved', artifactSha256: invocation.artifactSha256 });
    console.error(`approved ${invocation.artifactSha256} in ${written.path}`);
    process.exitCode = 0;
  } catch (err) {
    reportStageError(err);
  }
}
