/**
 * The ship run's production drive seams (specs/BRO-21-ship.spec.md R1,
 * beads bro-l42lx.2 + bro-vzatz): the fanout stage's `drive` starts or
 * resumes one child contract run per slice under the embedded
 * contract.pipeline.toml (the canonical bro-7d5nb stage set), and the
 * bound-e2e stage's `push` pushes a verified slice's worktree — through
 * its git hooks, never with a bypass.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { gitBin, type MaybePromise, type ReviewFacade, withFileLock } from '@broject/core';
import { guardWorkBranchPush, type PushGuard } from './git-host-identity.ts';
import {
  activeDelegation,
  type ChildOutcome,
  appendCustomerRecord,
  type CustomerDelegation,
  customerChannelLockPath,
  customerChannelPath,
  delegationRecord,
  type DelegationSpec,
  type EngineMap,
  type FanoutChild,
  type SliceLanding,
  fileJournal,
  formulaSha,
  isActGatePrRef,
  type JournalRow,
  type PipelineContext,
  type PipelineFormula,
  parsePipelineFormula,
  pipelineJournalPath,
  pipelineKey,
  resolveDelegation,
  type RunOptions,
  readCustomerFile,
  readJournalFile,
  referencedBeadIds,
  resumePipeline,
  runPipeline,
  SHIP_LINEAGE_CTX,
  type StageCall,
  writeFormulaSidecar,
} from '@broject/pipeline';
import { parse } from 'smol-toml';
import { readContained, writeContained } from './spec-io.ts';
import { FORMULA_FILES } from './skills-data.ts';

export const SHIP_FORMULA = 'ship.pipeline.toml';
export const CONTRACT_FORMULA = 'contract.pipeline.toml';

export interface LoadedFormula {
  name: string;
  formula: PipelineFormula;
  sha: string;
  bytes: string;
}

/** An embedded pipeline formula by file name — in-repo runs read the
 *  live formulas/ tree, published builds the generated bundle. */
export function embeddedFormula(name: string): LoadedFormula {
  const bytes = new Map(Object.entries(FORMULA_FILES)).get(name);
  if (bytes === undefined)
    throw new Error(`ship: the embedded formula ${name} is missing — rebuild bro`);
  return { name, formula: parsePipelineFormula(parse(bytes), name), sha: formulaSha(bytes), bytes };
}

/** The engine factory the child run binds — the production map under
 *  the contract formula's name and sha. */
export type ChildEngines = (formula: LoadedFormula) => EngineMap;

/** A child with journaled rows resumes; a missing file reads empty. */
const hasJournal = (file: string | null): file is string =>
  file !== null && readJournalFile(file).length > 0;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function landingContractError(runId: string, detail: string): Error {
  return new Error(`ship: child ${runId} ended with a malformed merge landing — ${detail}`);
}

interface MergeExtra {
  key: 'headSha' | 'url' | 'mergedBy';
  read: (merge: Record<string, unknown>) => unknown;
  write: (landing: Partial<SliceLanding>, value: string) => void;
}

const MERGE_EXTRAS: readonly MergeExtra[] = [
  {
    key: 'headSha',
    read: merge => merge.headSha,
    write: (landing, value) => {
      landing.headSha = value;
    },
  },
  {
    key: 'url',
    read: merge => merge.url,
    write: (landing, value) => {
      landing.url = value;
    },
  },
  {
    key: 'mergedBy',
    read: merge => merge.mergedBy,
    write: (landing, value) => {
      landing.mergedBy = value;
    },
  },
];

function malformedMergeExtra(merge: Record<string, unknown>): MergeExtra | undefined {
  return MERGE_EXTRAS.find(extra => {
    const value = extra.read(merge);
    return value !== undefined && typeof value !== 'string';
  });
}

function mergeExtras(merge: Record<string, unknown>, runId: string): Partial<SliceLanding> {
  const malformed = malformedMergeExtra(merge);
  if (malformed !== undefined) {
    throw landingContractError(runId, `${malformed.key} is malformed`);
  }
  const extras: Partial<SliceLanding> = {};
  for (const extra of MERGE_EXTRAS) {
    const value = extra.read(merge);
    if (typeof value === 'string') extra.write(extras, value);
  }
  return extras;
}

function mergeRecord(ctx: PipelineContext, runId: string): Record<string, unknown> {
  const merge = ctx.merge;
  if (!isRecord(merge)) {
    throw landingContractError(runId, 'the merge stage payload is missing');
  }
  return merge;
}

function assertMergeSettled(merge: Record<string, unknown>, runId: string): void {
  if (merge.verdict !== 'landed') {
    throw landingContractError(runId, 'the merge stage did not settle landed/MERGED');
  }
  if (merge.state !== 'MERGED') {
    throw landingContractError(runId, 'the merge stage did not settle landed/MERGED');
  }
}

function mergePr(merge: Record<string, unknown>, runId: string): SliceLanding['pr'] {
  if (!isActGatePrRef(merge.pr)) {
    throw landingContractError(runId, 'pr identity is malformed');
  }
  return merge.pr;
}

function mergeShaOf(merge: Record<string, unknown>, runId: string): string {
  if (typeof merge.mergeSha !== 'string') {
    throw landingContractError(runId, 'mergeSha is missing');
  }
  if (merge.mergeSha === '') throw landingContractError(runId, 'mergeSha is missing');
  return merge.mergeSha;
}

function mergeIdentity(
  ctx: PipelineContext,
  runId: string
): { merge: Record<string, unknown>; pr: SliceLanding['pr']; mergeSha: string } {
  const merge = mergeRecord(ctx, runId);
  assertMergeSettled(merge, runId);
  return { merge, pr: mergePr(merge, runId), mergeSha: mergeShaOf(merge, runId) };
}

/** The exact merge fact the child act-gate journaled under its `merge`
 *  stage scope. Reading the scoped payload is the journal contract: flat
 *  context keys can be overwritten by later stages, while this record is
 *  the payload the merge stage itself settled. */
function childLanding(ctx: PipelineContext, runId: string): SliceLanding {
  const identity = mergeIdentity(ctx, runId);
  return {
    pr: identity.pr,
    mergeSha: identity.mergeSha,
    ...mergeExtras(identity.merge, runId),
  };
}

/** A channel's rows scoped to the item the gate reads for — item-less
 *  rows stay in (the validation rejects them loud), sibling items drop. */
const itemRows = (rows: readonly unknown[], item: string): unknown[] =>
  rows.filter(r => !isRecord(r) || typeof r.item !== 'string' || r.item === item);

/** The parent run's active judge grant, validated under the parent's own
 *  run identity — undefined whenever there is nothing honest to inherit:
 *  no recorded customer, no pipeline plane, or no valid active row (an
 *  invalid or forged row never propagates, and never falls back). */
function parentGrant(dir: string, call: DelegationParentRef, key: string | undefined) {
  if (call.customer === undefined || call.customer === '') {
    return undefined;
  }
  const file = customerChannelPath({ dir, runId: call.runId });
  if (file === null) {
    return undefined;
  }
  return activeDelegation(itemRows(readCustomerFile(file), call.item), {
    runId: call.runId,
    item: call.item,
    customer: call.customer,
    key,
  });
}

interface DelegationParentRef {
  runId: string;
  item: string;
  customer?: string;
}

interface DelegationChildRef {
  run: string;
  item: string;
}

interface ChannelQuery {
  runId: string;
  item: string;
  customer: string | undefined;
  key: string | undefined;
}

/** The child-scoped derivative — the spec verbatim (stage names are the
 *  child formula's to interpret), the customer signer, a fresh MAC over
 *  the child's own run id, and signed parent lineage. The parent row's
 *  signature binds the parent runId and cannot transpose, so the ship
 *  machinery the customer authorized signs the derivative. */
interface DerivativeInput {
  child: DelegationChildRef;
  spec: DelegationSpec;
  by: string;
  key: string | undefined;
  parent: DelegationParentRef;
}

function derivativeOf(input: DerivativeInput) {
  const { child, parent } = input;
  return delegationRecord({
    runId: child.run,
    item: child.item,
    spec: input.spec,
    by: input.by,
    inheritedFrom: { run: parent.runId, item: parent.item },
    ...(input.key !== undefined ? { key: input.key } : {}),
  });
}

type ChildDelegationState =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'direct'; record: CustomerDelegation }
  | { kind: 'inherited'; record: CustomerDelegation };

/** A delegation row — the record shape the channel scan narrows on. */
const isDelegationRow = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && v.kind === 'delegation';

/** The latest delegation-shaped row — last wins. Malformed rows stay in
 *  the scan precisely so they fail validation instead of being skipped. */
function latestDelegationRow(rows: readonly unknown[]): Record<string, unknown> | undefined {
  for (const row of [...rows].reverse()) {
    if (isDelegationRow(row)) return row;
  }
  return undefined;
}

/** A stage the row claims to cover when it is a valid scoped judge grant.
 *  Validation independently rejects malformed stage lists; this only makes
 *  `resolveDelegation` evaluate rather than coverage-filter a valid row. */
const validationStage = (raw: Record<string, unknown>): string => {
  const first = Array.isArray(raw.stages) ? raw.stages.at(0) : undefined;
  return typeof first === 'string' && first !== '' ? first : 'accept';
};

/** The latest child-channel delegation, validated under the child run's
 *  own identity. Invalid and worker-signed rows are noise, never customer
 *  decisions; only a valid row without signed inheritance lineage is a
 *  direct customer decision that outranks reconciliation. */
function classifyChildDelegation(rows: readonly unknown[], q: ChannelQuery): ChildDelegationState {
  const scoped = itemRows(rows, q.item);
  const raw = latestDelegationRow(scoped);
  if (raw === undefined) return { kind: 'absent' };
  const resolved = resolveDelegation(scoped, { ...q, stage: validationStage(raw) });
  if (resolved.status === 'invalid') return { kind: 'invalid' };
  const record = raw as unknown as CustomerDelegation;
  return record.inherited_from === undefined
    ? { kind: 'direct', record }
    : { kind: 'inherited', record };
}

const sameStages = (a: string[] | undefined, b: string[] | undefined): boolean =>
  (a === undefined && b === undefined) ||
  (a !== undefined && b !== undefined && a.length === b.length && a.every(s => b.includes(s)));

/** Is the valid inherited row already exactly the parent's current grant? */
function currentDerivative(
  record: CustomerDelegation,
  grant: CustomerDelegation,
  parent: DelegationParentRef
): boolean {
  return [
    record.delegate === 'judge',
    record.by === grant.by,
    sameStages(record.stages, grant.stages),
    record.inherited_from?.run === parent.runId,
    record.inherited_from?.item === parent.item,
  ].every(Boolean);
}

/** Does the child channel need a fresh derivative? A direct customer
 *  decision always wins. With a valid parent grant, invalid rows and stale
 *  derivatives are superseded by the current grant. Without one, only an
 *  inherited active grant is revoked — an empty or already-failing channel
 *  gains no noise. */
function reconciliationNeeded(
  state: ChildDelegationState,
  grant: CustomerDelegation | undefined,
  parent: DelegationParentRef
): boolean {
  if (state.kind === 'direct') return false;
  if (grant !== undefined) {
    return state.kind !== 'inherited' || !currentDerivative(state.record, grant, parent);
  }
  return state.kind === 'inherited' && state.record.delegate === 'judge';
}

const specFor = (grant: CustomerDelegation | undefined): DelegationSpec =>
  grant === undefined
    ? { delegate: 'none' }
    : {
        delegate: 'judge',
        ...(grant.stages !== undefined ? { stages: grant.stages } : {}),
      };

/** The standing-delegation inheritance (bro-7ppcu, specs/BRO-21-ship.spec.md
 *  §standing delegation): `--delegate judge` is the customer's authority
 *  grant for the WHOLE ship run, so a fanout child must see it too — the
 *  parent's record lives on the parent run's channel, which the child's
 *  accept gate never reads. Before the child starts or resumes, the drive
 *  reconciles a child-scoped derivative under the channel mutex: same
 *  `delegate`/`stages` verbatim, same customer signer, re-signed for the
 *  child run id with signed parent lineage. Every resume re-reads the
 *  parent, so a later revocation or narrowing supersedes stale authority;
 *  malformed, invalid, or worker-signed child rows never suppress the
 *  current grant. A valid direct customer decision on the child channel
 *  still outranks inheritance. No initial valid parent delegation writes
 *  nothing; the child's gates ask the customer exactly as an undelegated
 *  run does. */
export function inheritDelegation(
  dir: string,
  parent: DelegationParentRef,
  child: DelegationChildRef
): void {
  const file = customerChannelPath({ dir, runId: child.run });
  if (file === null) return;
  if (parent.customer === undefined) return;
  if (parent.customer === '') return;
  withFileLock(
    customerChannelLockPath(file),
    () => {
      const key = pipelineKey();
      const grant = parentGrant(dir, parent, key);
      const q: ChannelQuery = {
        runId: child.run,
        item: child.item,
        customer: parent.customer,
        key,
      };
      const state = classifyChildDelegation(readCustomerFile(file), q);
      if (!reconciliationNeeded(state, grant, parent)) return;
      const by = grant?.by ?? parent.customer ?? '';
      appendCustomerRecord(file, derivativeOf({ child, spec: specFor(grant), by, key, parent }));
    },
    { label: 'customer delegation inheritance' }
  );
}

const ownValue = (obj: Record<string, unknown>, key: string): unknown =>
  Object.getOwnPropertyDescriptor(obj, key)?.value;

/** One non-empty lineage component, or a loud malformed-input failure. */
function lineagePart(raw: Record<string, unknown>, part: 'run' | 'item'): string {
  const value = ownValue(raw, part);
  if (typeof value !== 'string') {
    throw new Error(`wake: malformed ${SHIP_LINEAGE_CTX}.${part} in child journal`);
  }
  if (value.trim() === '') {
    throw new Error(`wake: malformed ${SHIP_LINEAGE_CTX}.${part} in child journal`);
  }
  return value;
}

function parseLineage(raw: unknown): { run: string; item: string } {
  if (!isRecord(raw)) {
    throw new Error(`wake: malformed ${SHIP_LINEAGE_CTX}.run in child journal`);
  }
  return { run: lineagePart(raw, 'run'), item: lineagePart(raw, 'item') };
}

/** The ship lineage seeded into a child run's first journal row. A malformed
 *  present marker fails loud — silently ignoring it would resume the child
 *  without the authority reconciliation its lineage declares. */
function lineageOf(records: readonly JournalRow[]): { run: string; item: string } | undefined {
  for (const row of records) {
    if (!isRecord(row.seed_ctx)) continue;
    const raw = ownValue(row.seed_ctx, SHIP_LINEAGE_CTX);
    if (raw !== undefined) return parseLineage(raw);
  }
  return undefined;
}

export interface WakeInheritanceView {
  runId: string;
  item: string;
  customer?: string;
  records: readonly JournalRow[];
}

/** The standalone `bro pipeline wake` half of inheritance: a ship child
 *  resumed outside `childDriver` reconciles against the parent named by
 *  its journaled lineage before the resolver hands the run to the runner. */
export function inheritWakeDelegation(dir: string, view: WakeInheritanceView): void {
  const lineage = lineageOf(view.records);
  if (lineage === undefined || view.customer === undefined) return;
  inheritDelegation(
    dir,
    { runId: lineage.run, item: lineage.item, customer: view.customer },
    { run: view.runId, item: view.item }
  );
}

function startChild(dir: string, child: FanoutChild, f: LoadedFormula, opts: RunOptions) {
  // the sidecar is what `bro pipeline wake` resumes the child under
  writeFormulaSidecar(dir, child.run, f.bytes);
  return runPipeline(f.formula, child.slice.id, opts);
}

/** The spec file the spec stage published as its own PR. Child slices
 *  carry the exact bytes so the implementation PR lands the contract on
 *  the default branch; carrying it in every slice is deterministic — an
 *  identical add/add merge keeps the same content and later slices are
 *  no-ops once the file is already present. */
function specCarrier(dir: string, call: StageCall): Record<string, unknown> {
  const scoped = isRecord(call.ctx.spec) ? call.ctx.spec : {};
  const rawPath = scoped.path ?? call.ctx.path;
  if (typeof rawPath !== 'string' || rawPath === '') return {};
  const root = resolve(dir);
  const text = readContained({ root, path: resolve(root, rawPath) });
  const pr = scoped.pr ?? call.ctx.pr;
  return {
    spec_file: { path: rawPath, text },
    ...(typeof pr === 'string' && pr !== '' ? { spec_pr: pr } : {}),
  };
}

/** The lineage contract a child inherits. Intent-referenced beads are
 *  inputs to the parent's work — triage excludes them from duplicate
 *  backlog, and the child's classify must honor exactly the same set
 *  instead of rediscovering a different one. */
function lineageSeed(call: StageCall): Record<string, unknown> {
  const intent = typeof call.ctx.intent === 'string' ? call.ctx.intent : '';
  const exclude = referencedBeadIds({ intent, item: call.item });
  return {
    run: call.runId,
    item: call.item,
    ...(exclude.length > 0 ? { exclude } : {}),
  };
}

/** fanout's `drive`: a child run per slice, resumed from its journal
 *  when one exists (a parked child wakes where it stopped). */
export function childDriver(
  dir: string,
  engines: ChildEngines,
  load = () => embeddedFormula(CONTRACT_FORMULA)
) {
  return async (call: StageCall, child: FanoutChild): Promise<ChildOutcome> => {
    const f = load();
    // the customer's standing delegation is the whole run's authority
    // grant — the child contract run inherits it before any of its
    // gates can park on a channel nobody answers (bro-7ppcu)
    inheritDelegation(dir, call, { run: child.run, item: child.slice.id });
    const file = pipelineJournalPath({ dir, runId: child.run });
    const opts: RunOptions = {
      dir,
      runId: child.run,
      engines: engines(f),
      formulaSha: f.sha,
      admit: () => true,
      ctx: {
        work_order: child.workOrder,
        slice: child.slice.key,
        [SHIP_LINEAGE_CTX]: lineageSeed(call),
        ...specCarrier(dir, call),
      },
      ...(call.customer !== undefined ? { customer: call.customer } : {}),
    };
    const r = hasJournal(file)
      ? await resumePipeline(f.formula, child.slice.id, fileJournal(file), opts)
      : await startChild(dir, child, f, opts);
    return {
      runId: r.runId,
      outcome: r.outcome,
      stage: r.stage,
      ...(r.verdict !== undefined ? { verdict: r.verdict } : {}),
      ...(r.alert !== undefined ? { alert: r.alert } : {}),
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
      ...(r.outcome === 'end' ? { landing: childLanding(r.ctx, r.runId) } : {}),
    };
  };
}

/** The git seam the push runs through — injectable for tests. Returns
 *  stdout so callers can probe remote state (`ls-remote`, `show`). */
export type GitRun = (args: string[], cwd: string) => string;

// gitBin() — the absolute resolved binary, never a PATH lookup at spawn
// (SonarCloud S4036, same seam as skills-spawn/otel). The env stays
// inherited on purpose: the push runs the worktree's git hooks, which
// resolve their own toolchain (node, npm, …) through the operator's PATH.
export const gitRun: GitRun = (args, cwd) =>
  execFileSync(gitBin(), args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString('utf8');

/** bound-e2e's `push`: the verified slice's HEAD to its upstream branch.
 *  Hooks run (no `--no-verify`, ever); a refused push throws — the
 *  identity guard refuses first, before the network sees the pack. */
export function worktreePush(git: GitRun = gitRun, guard: PushGuard = guardWorkBranchPush) {
  return (_call: StageCall, worktree: string): MaybePromise<void> => {
    const refused = guard(worktree, 'origin');
    if (refused !== undefined) {
      throw new Error(refused);
    }
    git(['push', '--set-upstream', 'origin', 'HEAD'], worktree);
  };
}

interface SpecFilePayload {
  path: string;
  text: string;
}

const malformedSpecFile = (item: string): Error =>
  new Error(`slice ${item}: spec_file must carry non-empty path and exact text`);

/** Validate the journaled carrier at the boundary, one contract clause at a
 *  time. A malformed payload is journal corruption and fails loud before any
 *  write; an absent payload is the ordinary non-carrier case. */
function specFilePayload(spec: Record<string, unknown>, item: string): SpecFilePayload {
  const path = spec.path;
  if (typeof path !== 'string') throw malformedSpecFile(item);
  if (path === '') throw malformedSpecFile(item);
  const text = spec.text;
  if (typeof text !== 'string') throw malformedSpecFile(item);
  return { path, text };
}

function journaledSpecFile(call: StageCall): SpecFilePayload | undefined {
  const spec = call.ctx.spec_file;
  if (!isRecord(spec)) return undefined;
  return specFilePayload(spec, call.item);
}

/** bound-e2e's deterministic spec-carrier preparation. The exact bytes
 *  journaled into the child run become a normal committed file before
 *  the committed-tree cleanliness/proof reads; when the branch already
 *  carries identical content (resume or a sibling slice merged first)
 *  there is no empty commit. */
export function specFilePrepare(git: GitRun = gitRun) {
  return (call: StageCall, worktree: string): void => {
    const spec = journaledSpecFile(call);
    if (spec === undefined) return;
    const root = resolve(worktree);
    writeContained({ root, path: resolve(root, spec.path), text: spec.text });
    if (git(['status', '--porcelain', '--', spec.path], worktree).trim() === '') return;
    git(['add', '--', spec.path], worktree);
    git(['commit', '-m', `docs(spec): carry ${spec.path}`], worktree);
  };
}

/** The slice PR's intended base — the default branch `origin/HEAD`
 *  names in the worktree's repo. A missing or malformed symref fails
 *  loud: silently omitting `base` would let an existing same-head PR
 *  against another branch satisfy creation. */
function defaultBaseOf(git: GitRun, worktree: string, item: string): string {
  const ref = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], worktree).trim();
  const prefix = 'origin/';
  if (!ref.startsWith(prefix) || ref.length === prefix.length) {
    throw new Error(`slice ${item}: cannot resolve the default base branch from origin/HEAD`);
  }
  return ref.slice(prefix.length);
}

/** bound-e2e's `publish` (bro-blzlc): the pushed slice branch becomes
 *  ONE pull request through the review host's idempotent-by-head-and-base
 *  `createPr` — the same seam spec-author publish uses, so an externally
 *  created PR for the intended default branch is found and journaled,
 *  never duplicated or confused with a same-head PR against another base.
 *  The branch is read off the worktree itself (the push published exactly
 *  this HEAD's branch); a host without PR creation fails loud — a pushed
 *  slice with no review object is precisely the defect this seam closes,
 *  never a skippable step. The returned url is what verify journals as
 *  `draft_pr` — review/accept/merge all resolve the same identity. */
export function slicePrPublish(
  host: () => ReviewFacade,
  title: (call: StageCall) => string,
  git: GitRun = gitRun
) {
  return (call: StageCall, worktree: string): { pr: string } => {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).trim();
    if (branch === '' || branch === 'HEAD') {
      throw new Error(
        `slice ${call.item}: the worktree is detached — the pushed branch cannot be named`
      );
    }
    const base = defaultBaseOf(git, worktree, call.item);
    const review = host();
    const repo = review.resolveRepo([]);
    if (review.createPr === undefined) {
      throw new Error(`review host for ${repo} cannot create pull requests`);
    }
    const body =
      `Slice ${call.item} of ship run ${call.runId}.\n\n` +
      'Opened by the verify stage after the verified slice branch was pushed — ' +
      'the implementation PR the review/accept/merge gates act on.';
    return { pr: review.createPr({ repo, head: branch, base, title: title(call), body }).url };
  };
}
