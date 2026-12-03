/**
 * The `accept` stage engine (specs/bro-7d5nb.md §stages) — the
 * customer-acceptance gate, the only stage in the chain that
 * suspends for a human/agent input it does not produce itself:
 *
 *   emit evidence bundle → suspend (pending intent) → resume when
 *   the customer's verdict lands → accepted|rejected|abandon
 *
 * The bundle `{verify rows, diff summary, draft_pr?}` is assembled
 * from the JOURNAL's settled records — same authority split as
 * capture's land context and review's fix history: the intent row is
 * the crash anchor, so what the customer sees must be what the
 * journal can prove, never a stale ctx. `emit` carries it to the
 * run's recorded customer channel (user → notify/mailbox, agent →
 * the A2A surface — transport is the seam's problem; the gate's
 * semantics are identical either way).
 *
 * Suspension: `invoke` emits then answers 'pending' — the runner
 * parks WITHOUT a verdict row, leaving the emit intent as the
 * resume anchor. A wake's `recheck` consults `verdictStore`: no
 * record → idempotent re-emit + 'pending' (an emit may have died
 * mid-flight inside the crash window — at-least-once delivery on a
 * dedup-keyed channel beats a run that waits on a bundle nobody
 * ever saw); a record → it settles or alerts.
 *
 * The identity gate: `accepted_by` must equal `call.customer` — the
 * identity recorded at run creation, carried on the call, never in
 * ctx where a payload could overwrite it. Anything else fails
 * closed: wrong signer → `customer-mismatch` park, malformed record
 * → `verdict-malformed` park, `rejected` without non-empty `notes` →
 * `fix-notes-missing` park (the customer's fix scope, same contract
 * as review's). A run with NO recorded customer fails before emit —
 * no evidence leaks to a gate nobody can pass. The run NEVER moves
 * on a bad verdict; a corrected record on a later wake can still
 * settle — the alert rows are repairable parks, not tombstones.
 *
 * The label check alone is NOT the trust model — a worker can read
 * the recorded customer off this same journal and assert it via
 * `--by`. When a channel key is configured (`deps.keyFor`, default
 * {@link pipelineKey}: `BRO_PIPELINE_KEY` →
 * `~/.config/bro/pipeline.key`, outside every worktree) the verdict
 * must ALSO carry a `signature` — an hmac-sha256 over
 * `runId|item|kind|digest({verdict,notes})|signer|ts`, so rewritten
 * fix-scope notes break the MAC too. A missing or wrong MAC parks
 * `verdict-forged`, consumed by detail like the malformed-answer
 * pattern so the same forged record cannot re-alert every wake. No
 * key configured → the unsigned degraded mode: `accepted_by` is
 * operator-trust label-checking, never cryptographic proof.
 *
 * Two more ledger rules keep the gate honest across re-entry:
 *
 *   - the record's `item` must name THIS run's item — a verdict
 *     written to this run's channel for another item (`--run` pins
 *     blindly, the per-run file is the only scoping) is malformed
 *     input, never a settling one;
 *   - a verdict settles ONE accept entry only. `rejected → work`
 *     re-enters accept after the fix round with the SAME channel
 *     record still latest; re-settling it would burn a fix round
 *     per wake until exhaustion. The journal is the consumption
 *     ledger — the settled accept record's payload echoes the
 *     verdict record it consumed — so a deep-equal latest record
 *     reads as 'pending': the gate waits for a FRESH customer
 *     decision on every entry.
 */
import { type JudgeFacade, JudgeUnavailable, type MaybePromise } from '@broject/core';
import { pipelineKey, recordSignatureValid } from '../customer.ts';
import { type DelegationQuery, delegationStamp, resolveDelegation } from '../delegation.ts';
import { type JournalRow, journalRecords } from '../journal.ts';
import {
  askQuestion,
  type DelegateOpts,
  delegateQuestion,
  type Question,
  type QuestionReturn,
} from '../questions.ts';
import {
  type EngineAlert,
  type EngineHandler,
  type EngineOutcome,
  PARK_ALERTS,
  STAGE_INTENTS,
  type StageCall,
} from '../runner.ts';

/** The `rejected` verdict — the one whose `notes` are the fix scope
 *  (required non-empty, same fail-closed contract as review.fix). */
export const REJECTED_VERDICT = 'rejected';

/** The verify intent word — `STAGE_INTENTS.e2e`, the journal
 *  signature of the stage whose settled rows ARE the AC evidence. */
const VERIFY_INTENT = STAGE_INTENTS.e2e;

/** What the customer signs on — the spec's `{verify rows, diff
 *  summary, draft_pr?}`, each piece provenance-stamped from the
 *  journal. */
export interface EvidenceBundle {
  /** the run this evidence belongs to */
  runId: string;
  /** the pipeline item */
  item: string;
  /** every settled verify-intent record, seq order — the stage name,
   *  verdict, ts, and full payload (the AC rows live inside) */
  verify: { stage: string; verdict: string; ts: string; payload?: unknown }[];
  /** the freshest journaled `diff` field — the review/work stage's
   *  diff provenance summary ({files, base, head, …}) */
  diff?: unknown;
  /** the freshest journaled `draft_pr` field — the review surface a
   *  work stage already opened */
  draft_pr?: unknown;
}

/** The accept payload — spec §typed stage outputs `{accepted_by,
 *  notes?}` plus the signing ts for provenance. `notes` on `rejected`
 *  is the scoped-fix scope the runner's fix-verdict binding reads. */
export interface AcceptPayload {
  accepted_by: string;
  notes?: string;
  ts?: string;
  /** a delegated accept (specs/BRO-21-ship.spec.md R3) — the judge
   *  decided under the customer's standing delegation; `accepted_by`
   *  stays the customer whose signed record authorized it */
  decided_by?: 'judge';
  model?: string;
  confidence?: number;
}

/** The judge a delegated accept asks — resolved per call. `judge`
 *  undefined means none is configured; a resolver that throws
 *  {@link JudgeUnavailable} reads the same (judge-unavailable). */
export interface AcceptJudge {
  judge: JudgeFacade | undefined;
  /** `judge.confidence` — the honor threshold */
  confidence: number;
}

/** Standing-delegation wiring for the accept gate
 *  (specs/BRO-21-ship.spec.md §Interview contract). Absent → the gate
 *  waits for the customer's own verdict, exactly as before. */
export interface AcceptDelegate {
  /** the judge + threshold — resolved lazily, only when a valid
   *  delegation is in force */
  resolve: () => MaybePromise<AcceptJudge>;
  /** this run's raw customer-channel rows — the delegation reader
   *  resolves the latest delegation record over them. Prod binds
   *  {@link fileChannelRows}. */
  channel: (call: StageCall) => MaybePromise<readonly unknown[]>;
}

export interface AcceptDeps {
  /** the customer channel — receives the evidence bundle. MUST be
   *  idempotent on (runId, stage): `recheck` re-emits while the
   *  verdict is still absent (the first emit may have died inside
   *  the pending intent's crash window), and a non-deduped channel
   *  would spam the customer on every wake. Prod binds notify/
   *  mailbox or the A2A surface keyed by the run. */
  emit: (call: StageCall, bundle: EvidenceBundle) => MaybePromise<void>;
  /** reads the customer's verdict record `{verdict, accepted_by,
   *  notes?, ts?}` — undefined while the customer has not answered.
   *  Prod binds {@link fileVerdictStore}, the run's
   *  `<run>.customer.jsonl` channel the CLI writes. Returned raw:
   *  the stage validates shape + identity and fails closed on a
   *  malformed record. */
  verdictStore: (call: StageCall) => MaybePromise<unknown>;
  /** the channel's shared HMAC key — resolved per call so a key
   *  appearing mid-run takes effect on the next read. Default
   *  {@link pipelineKey} (env `BRO_PIPELINE_KEY` →
   *  `~/.config/bro/pipeline.key`). When it resolves, every verdict
   *  record MUST carry a `signature` that verifies — a missing or
   *  wrong MAC parks `verdict-forged`. Inject `() => undefined` to
   *  pin the unsigned label-check mode (operator trust — no
   *  cryptographic binding). */
  keyFor?: () => MaybePromise<string | undefined>;
  /** standing judge delegation — when the customer's signed
   *  delegation record covers this stage and no verdict is waiting,
   *  the judge decides; only a confident `accepted` settles. */
  delegate?: AcceptDelegate;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A row that produced real stage output — the runner's own read:
 *  alerts carry no verdict, admit rows carry refusal detail, a
 *  pending intent produced nothing. */
const settledRow = (r: JournalRow): boolean =>
  r.alert === undefined && r.verdict !== undefined && r.admit !== true;

/** This run's settled records, seq order — the journal's own filter
 *  (run_id + item) so foreign runs' evidence never leaks in. */
function settledOf(call: StageCall): JournalRow[] {
  return journalRecords(
    call.journal.rows().filter(r => r.run_id === call.runId && r.item === call.item)
  ).filter(settledRow);
}

/** The freshest settled payload carrying `key`. Malformed values
 *  throw — reaching past a broken freshest field would hand the
 *  customer stale evidence the run already superseded; broken
 *  journal data fails closed like every other broken-context branch. */
function lastField(
  records: JournalRow[],
  key: 'diff' | 'draft_pr',
  ok: (v: unknown) => boolean,
  what: string
): unknown {
  for (let i = records.length - 1; i >= 0; i--) {
    const p = records[i].payload;
    if (!isRecord(p) || !(key in p)) {
      continue;
    }
    const v = p[key];
    if (!ok(v)) {
      throw new Error(`accept: run journaled a malformed ${key} — expected ${what}`);
    }
    return v;
  }
  return undefined;
}

const isDiffSummary = (v: unknown): boolean => isRecord(v);
const isPrRef = (v: unknown): boolean => (typeof v === 'string' && v !== '') || isRecord(v);

/** The evidence bundle — journal authority, deterministically
 *  re-assembled on every re-emit (the idempotent emit's dedup key is
 *  content-stable). */
export function evidenceBundle(call: StageCall): EvidenceBundle {
  const records = settledOf(call);
  const bundle: EvidenceBundle = {
    runId: call.runId,
    item: call.item,
    verify: records
      .filter(r => r.intent === VERIFY_INTENT)
      .map(r => ({
        stage: r.stage,
        verdict: r.verdict as string,
        ts: r.ts,
        ...(r.payload !== undefined ? { payload: r.payload } : {}),
      })),
  };
  const diff = lastField(records, 'diff', isDiffSummary, 'a diff-summary record');
  if (diff !== undefined) {
    bundle.diff = diff;
  }
  const pr = lastField(records, 'draft_pr', isPrRef, 'a pr ref — string or record');
  if (pr !== undefined) {
    bundle.draft_pr = pr;
  }
  return bundle;
}

const malformed = (detail: string): EngineAlert => ({
  alert: PARK_ALERTS.verdictMalformed,
  detail,
});

/** Has THIS record already settled an accept entry? The journal is
 *  the consumption ledger — the settled accept record's payload IS
 *  the verdict record it consumed (the engine echoes
 *  accepted_by/notes/ts verbatim). A latest channel record that
 *  deep-equals the last settled accept's (verdict, payload) has
 *  already moved this gate once and must not move it again — the
 *  customer decides each entry fresh. */
function consumedVerdict(call: StageCall, verdict: string, payload: AcceptPayload): boolean {
  // ANY settled customer-signed entry, not only the last: a delegated
  // accept can settle between a rejection and the next entry, and the
  // stale rejection must still read as spent. Delegated settles echo
  // no channel verdict — they never consume one.
  return settledOf(call).some(r => {
    const p = r.payload;
    return (
      r.stage === call.stage.name &&
      r.verdict === verdict &&
      isRecord(p) &&
      p.decided_by === undefined &&
      p.accepted_by === payload.accepted_by &&
      (p.notes ?? null) === (payload.notes ?? null) &&
      (p.ts ?? null) === (payload.ts ?? null)
    );
  });
}

/** One gate rule on the verdict record — the fail-closed alert it
 *  raises, or undefined when the record passes it. */
type VerdictGate = (call: StageCall, raw: Record<string, unknown>) => EngineAlert | undefined;

/** raw.verdict names one of the stage's declared verdict words. */
const verdictDeclared: VerdictGate = (call, raw) => {
  const v = raw.verdict;
  return typeof v === 'string' && call.stage.verdicts.includes(v)
    ? undefined
    : malformed(
        `verdict ${JSON.stringify(v)} is not one of the accept stage's verdicts ` +
          `(${call.stage.verdicts.join('|')})`
      );
};

/** The record names THIS run's item — attribution: the channel file
 *  keys the run, and a record naming another item (a blindly pinned
 *  --run's foreign verdict) is malformed input, never a settling one. */
const itemAttributed: VerdictGate = (call, raw) =>
  raw.item === call.item
    ? undefined
    : malformed(
        `verdict names item ${JSON.stringify(raw.item)} — ` +
          `this run's item is ${JSON.stringify(call.item)}`
      );

/** `accepted_by` is a non-empty string — the signer the gate compares. */
const signerField: VerdictGate = (_call, raw) =>
  typeof raw.accepted_by === 'string' && raw.accepted_by !== ''
    ? undefined
    : malformed('accepted_by is missing or not a non-empty string');

/** `notes` is a string when present — shape before the notes rule. */
const notesField: VerdictGate = (_call, raw) =>
  raw.notes === undefined || typeof raw.notes === 'string'
    ? undefined
    : malformed('notes must be a string when present');

/** `ts` is a string when present — shape before provenance use. */
const tsField: VerdictGate = (_call, raw) =>
  raw.ts === undefined || typeof raw.ts === 'string'
    ? undefined
    : malformed('ts must be a string when present');

/** The identity gate — only the recorded customer moves accept; a
 *  worker's signature is a park, never a transition. */
const signerMatches: VerdictGate = (call, raw) =>
  raw.accepted_by === call.customer
    ? undefined
    : {
        alert: PARK_ALERTS.customerMismatch,
        detail:
          `verdict signed by ${JSON.stringify(raw.accepted_by)} — ` +
          `run customer is ${JSON.stringify(call.customer)}`,
      };

/** The alert detail for a failed MAC — echoes the record's own
 *  fields verbatim so a later wake recognizes the SAME record
 *  ({@link forgedAlready}): identical detail → the park already
 *  journaled; different detail → a fresh record evaluates anew.
 *  `notes` is part of the fingerprint — two forged verdicts that
 *  differ only in their fix scope are DIFFERENT records; omitting
 *  it would silently consume the second instead of re-alerting. */
const forgedDetail = (raw: Record<string, unknown>): string =>
  `verdict record signature does not verify under the channel key ` +
  `(signature=${JSON.stringify(raw.signature ?? null)} ` +
  `verdict=${JSON.stringify(raw.verdict)} ` +
  `notes=${JSON.stringify(raw.notes ?? null)} ` +
  `accepted_by=${JSON.stringify(raw.accepted_by)} ` +
  `ts=${JSON.stringify(raw.ts)}) — forged input or a rotated key`;

/** The cryptographic identity gate — when a channel key is
 *  configured the record's `signature` must verify over
 *  `runId|item|kind|digest({verdict,notes})|signer|ts`; a missing
 *  or wrong MAC is `verdict-forged`, never a settle (the payload
 *  digest binds `notes` — a rewritten fix scope fails the same
 *  way). Runs BEFORE the label gate: `accepted_by` is self-asserted
 *  text a journal-reader can copy — a forged label reports as
 *  forgery, not a mere mismatch, and a keyless record never reaches
 *  the check it was built to fool. */
const signatureGate =
  (key: string): VerdictGate =>
  (call, raw) =>
    recordSignatureValid({ key, runId: call.runId, record: raw })
      ? undefined
      : { alert: PARK_ALERTS.verdictForged, detail: forgedDetail(raw) };

/** A string with no non-whitespace content — no fix scope at all. */
const blank = (v: string | undefined): boolean => v === undefined || v.trim() === '';

/** `rejected` carries non-empty notes — the customer's fix scope
 *  (same contract as review.fix). Runs after the shape gates, so
 *  `notes` here is a string or absent. */
const fixNotesPresent: VerdictGate = (_call, raw) =>
  raw.verdict === REJECTED_VERDICT && blank(raw.notes as string | undefined)
    ? {
        alert: PARK_ALERTS.fixNotesMissing,
        detail: "accept.rejected requires non-empty notes — the customer's fix scope",
      }
    : undefined;

/** The fail-closed record gates, in contract order — the FIRST
 *  complaint is the alert raised, so a record failing several rules
 *  still surfaces the same park the sequential chain produced
 *  (shape → attribution → fields → signature → identity → fix
 *  scope). The MAC gate only enters the chain when a channel key is
 *  configured — no key means the unsigned label-check mode, with
 *  all of `accepted_by`'s self-assertion caveats. */
const gatesFor = (key: string | undefined): readonly VerdictGate[] => [
  verdictDeclared,
  itemAttributed,
  signerField,
  notesField,
  tsField,
  ...(key !== undefined ? [signatureGate(key)] : []),
  signerMatches,
  fixNotesPresent,
];

/** Has THIS forged record already parked? The last DECIDED row for
 *  this (run, item, stage) carries the park — the wake's own
 *  write-ahead intent sits between it and now, so scan past rows
 *  that are undecided anchors (neither verdict nor alert). A
 *  `verdict-forged` alert with the detail the record itself
 *  produced ({@link forgedDetail} echoes its fields verbatim) means
 *  it already alerted once and is consumed — the gate waits
 *  'pending' for a FRESH record instead of re-alerting every wake
 *  (the malformed-answer consume pattern). A different decided row
 *  — a settle, another alert — means the forgery never parked here
 *  and reports normally. */
const forgedAlready = (call: StageCall, detail: string | undefined): boolean => {
  const rows = call.journal
    .rows()
    .filter(r => r.run_id === call.runId && r.item === call.item && r.stage === call.stage.name);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.alert === undefined && r.verdict === undefined) {
      continue; // pending intent anchor — no decision yet
    }
    return r.alert === PARK_ALERTS.verdictForged && r.detail === detail;
  }
  return false;
};

/** The journaled echo of the record the gate consumes —
 *  `accepted_by` always, `notes`/`ts` only when the record carried
 *  them (the consumption ledger deep-equals on these fields). */
const verdictPayload = (raw: Record<string, unknown>): AcceptPayload => ({
  accepted_by: raw.accepted_by as string,
  ...(raw.notes !== undefined ? { notes: raw.notes as string } : {}),
  ...(raw.ts !== undefined ? { ts: raw.ts as string } : {}),
});

/** The verdict record → a settling result, 'pending', or a
 *  fail-closed alert — every gate rule in one place so invoke and
 *  recheck can never disagree on what counts. `key` is the channel
 *  key this call resolved: configured → the MAC gate is in the
 *  chain; undefined → the unsigned label-check mode. */
function outcomeFromVerdict(call: StageCall, raw: unknown, key: string | undefined): EngineOutcome {
  if (raw === undefined) {
    return 'pending';
  }
  if (!isRecord(raw)) {
    return malformed('the customer verdict record is not a record');
  }
  for (const gate of gatesFor(key)) {
    const denied = gate(call, raw);
    if (denied !== undefined) {
      // a forged verdict parks once — the journaled alert is the
      // consumption ledger, so an identical record on later wakes
      // waits 'pending' for a FRESH record rather than re-alerting
      // (the malformed-answer consume pattern)
      if (denied.alert === PARK_ALERTS.verdictForged && forgedAlready(call, denied.detail)) {
        return 'pending';
      }
      return denied;
    }
  }
  const payload = verdictPayload(raw);
  const verdict = raw.verdict as string; // a declared word — the shape gate proved it
  if (consumedVerdict(call, verdict, payload)) {
    // this exact record already settled an earlier accept entry —
    // the customer must decide each entry fresh; the pending intent
    // stays the resume anchor until a new record lands
    return 'pending';
  }
  return { verdict, payload };
}

// --- standing delegation (specs/BRO-21-ship.spec.md R3) ----------------------

/** The alerts that hand a delegated accept back to the customer. */
const HANDBACK_ALERTS = new Set<string>([
  PARK_ALERTS.judgeAbstained,
  PARK_ALERTS.judgeUnavailable,
  PARK_ALERTS.delegationInvalid,
]);

/** The latest handback detail within THIS accept entry — scanning
 *  back over this (run, item, stage)'s rows, skipping intent anchors
 *  and non-settling alerts (a forged/malformed verdict park must not
 *  hide the handback before it), stopping at the entry boundary: a
 *  settled verdict row is an earlier entry's, so its handbacks never
 *  suppress this entry's decision. */
function handbackDetail(call: StageCall): string | undefined {
  const rows = call.journal
    .rows()
    .filter(r => r.run_id === call.runId && r.item === call.item && r.stage === call.stage.name);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r.verdict !== undefined) {
      return undefined; // an earlier entry settled here — this entry has no handback
    }
    if (r.alert !== undefined && HANDBACK_ALERTS.has(r.alert)) {
      return r.detail ?? '';
    }
  }
  return undefined;
}

/** What each accept verdict does — the consequence the judge (and the
 *  customer reading the question) decides on. */
const VERDICT_CONSEQUENCES = new Map<string, string>([
  ['accepted', 'the run moves on to merge — signed for the customer by their delegation'],
  [REJECTED_VERDICT, 'the run re-enters the fix path — the customer writes the fix scope'],
  ['abandon', 'the run closes terminal — nothing merges'],
]);

/** The accept question — one option per declared verdict word. */
const acceptQuestion = (call: StageCall): Question =>
  askQuestion({
    id: 'accept',
    stage: call.stage.name,
    prompt: `Does the evidence for ${call.item} meet its acceptance criteria?`,
    options: call.stage.verdicts.map(v => ({
      id: v,
      label: v,
      consequence: VERDICT_CONSEQUENCES.get(v) ?? `the run takes the ${v} transition`,
    })),
  });

/** The judge seam under the unavailability contract — a resolver
 *  that throws JudgeUnavailable reads as no judge (handed back as
 *  `judge-unavailable`); any other error is a caller bug and
 *  propagates. */
async function resolveJudge(d: AcceptDelegate): Promise<AcceptJudge | { unavailable: string }> {
  try {
    return await d.resolve();
  } catch (e) {
    if (e instanceof JudgeUnavailable) {
      return { unavailable: e.message };
    }
    throw e;
  }
}

/** Why a question came back → the park alert it raises. */
const RETURN_ALERTS = new Map<QuestionReturn, string>([
  ['judge-abstained', PARK_ALERTS.judgeAbstained],
  ['judge-unavailable', PARK_ALERTS.judgeUnavailable],
]);

/** A handback park — the detail carries the consumption stamp of the
 *  delegation row it answers for. */
const handback = (alert: string, detail: string, stamp: string): EngineAlert => ({
  alert,
  detail: `${detail}${stamp}`,
});

/** Ask the judge under a valid delegation. A stage with fewer than
 *  two verdicts has nothing to delegate and hands back unasked. Only
 *  a confident `accepted` settles: `rejected` needs the customer's fix scope and
 *  `abandon` is terminal — the judge may lean there, but the customer
 *  signs it. */
async function judgeAccept(
  call: StageCall,
  d: AcceptDelegate,
  stamp: string
): Promise<EngineOutcome> {
  const verdicts = call.stage.verdicts;
  if (verdicts.length < 2) {
    // a one-verdict accept stage is valid formula, but a question
    // needs two author options — there is no choice to delegate
    return handback(
      PARK_ALERTS.judgeUnavailable,
      `accept stage ${call.stage.name} declares one verdict (${verdicts.join(', ')}) — ` +
        'no choice to delegate; the customer signs this one',
      stamp
    );
  }
  const j = await resolveJudge(d);
  if ('unavailable' in j) {
    return handback(PARK_ALERTS.judgeUnavailable, j.unavailable, stamp);
  }
  const question: Question = acceptQuestion(call);
  const opts: DelegateOpts = {
    judge: j.judge,
    confidence: j.confidence,
    question,
    state: evidenceBundle(call),
  };
  const decision = await delegateQuestion(opts);
  if (decision.status !== 'decided') {
    return handback(
      RETURN_ALERTS.get(decision.status) ?? PARK_ALERTS.judgeAbstained,
      decision.detail,
      stamp
    );
  }
  if (decision.option !== 'accepted') {
    return handback(
      PARK_ALERTS.judgeAbstained,
      `judge leaned ${decision.option} (confidence ${decision.confidence}) — ` +
        'only an accept is delegable; the customer signs this one',
      stamp
    );
  }
  const payload: AcceptPayload = {
    accepted_by: call.customer as string, // the customer gate proved it
    decided_by: 'judge',
    model: decision.model,
    confidence: decision.confidence,
  };
  return { verdict: 'accepted', payload };
}

/** No customer verdict waiting → consult the standing delegation.
 *  None in force → 'pending' (the customer decides). This entry was
 *  handed back for the SAME latest delegation row → 'pending': the
 *  question is the customer's now, so neither the judge nor the
 *  invalid-row alert repeats every wake. Any other latest row — one
 *  appended after the handback, whatever its `ts` says — is evaluated
 *  afresh: an invalid one hands back as `delegation-invalid` (a
 *  worker cannot delegate, and a malformed row never stalls
 *  silently), a valid one asks the judge. */
async function delegatedAccept(
  call: StageCall,
  d: AcceptDelegate,
  key: string | undefined
): Promise<EngineOutcome> {
  const query: DelegationQuery = {
    runId: call.runId,
    item: call.item,
    stage: call.stage.name,
    customer: call.customer,
    key,
  };
  const status = resolveDelegation(await d.channel(call), query);
  if (status.status === 'none') {
    return 'pending';
  }
  const stamp = delegationStamp(status.fingerprint);
  if (handbackDetail(call)?.endsWith(stamp) === true) {
    return 'pending';
  }
  if (status.status === 'invalid') {
    return handback(PARK_ALERTS.delegationInvalid, status.detail, stamp);
  }
  const out = await judgeAccept(call, d, stamp);
  return isSettle(out) && !(await stillInForce(call, d, query, status.fingerprint))
    ? 'pending'
    : out;
}

/** A settling outcome — a verdict, not an alert or 'pending'. */
const isSettle = (o: EngineOutcome): boolean => typeof o === 'object' && 'verdict' in o;

/** Is the delegation row the judge answered under STILL the latest
 *  active one? Re-read after the judge returns: a customer who revoked
 *  (`none`) or replaced the row while the decide was in flight must
 *  not be settled for — the gate stays the customer's ('pending'),
 *  and a replacement row is evaluated on the next wake. */
async function stillInForce(
  call: StageCall,
  d: AcceptDelegate,
  query: DelegationQuery,
  fingerprint: string
): Promise<boolean> {
  const now = resolveDelegation(await d.channel(call), query);
  return now.status === 'active' && now.fingerprint === fingerprint;
}

/** The gate's full read — the customer's verdict first; with no
 *  settling verdict, the standing delegation (when wired). */
async function settle(
  call: StageCall,
  deps: AcceptDeps,
  raw: unknown,
  key: string | undefined
): Promise<EngineOutcome> {
  const out = outcomeFromVerdict(call, raw, key);
  if (out !== 'pending' || deps.delegate === undefined) {
    return out;
  }
  const delegated = await delegatedAccept(call, deps.delegate, key);
  if (!isSettle(delegated)) {
    return delegated;
  }
  // a verdict the customer signed while the judge decided outranks the
  // delegation — re-read the store before journaling the judge's accept
  const late = outcomeFromVerdict(call, await deps.verdictStore(call), key);
  return late === 'pending' ? delegated : late;
}

/** No recorded customer → the gate can never pass → fail closed
 *  BEFORE the bundle emits (evidence must not leak to a channel
 *  nobody can sign through). */
const customerGate = (call: StageCall): EngineAlert | undefined =>
  call.customer === undefined || call.customer === ''
    ? {
        alert: PARK_ALERTS.customerMismatch,
        detail: 'run has no recorded customer — no identity can sign accept',
      }
    : undefined;

/**
 * The accept stage as an EngineHandler for the runner's `accept`
 * slot. `invoke` emits the evidence bundle then settles a
 * pre-landed verdict or answers 'pending'; `recheck` polls the
 * store — a landed verdict settles/alerts, absence re-emits
 * (idempotent channel) and stays pending. Neither path ever
 * fabricates a verdict: the customer's record is the only input
 * that moves this gate.
 */
export function acceptStage(deps: AcceptDeps): EngineHandler {
  const keyFor = deps.keyFor ?? pipelineKey;
  return {
    async invoke(call: StageCall): Promise<EngineOutcome> {
      const denied = customerGate(call);
      if (denied !== undefined) {
        return denied;
      }
      const key = await keyFor();
      await deps.emit(call, evidenceBundle(call));
      return settle(call, deps, await deps.verdictStore(call), key);
    },
    async recheck(call: StageCall): Promise<EngineOutcome | undefined> {
      const denied = customerGate(call);
      if (denied !== undefined) {
        return denied;
      }
      const key = await keyFor();
      let raw = await deps.verdictStore(call);
      if (raw === undefined) {
        // the emit may have died inside the pending intent's crash
        // window — re-emit (the channel dedups on run+stage); with no
        // delegation in force the gate stays suspended and the intent
        // remains the resume anchor. The store is re-read after the
        // emit (as invoke does): a verdict the customer signed while
        // it was in flight outranks the standing delegation.
        await deps.emit(call, evidenceBundle(call));
        raw = await deps.verdictStore(call);
      }
      return settle(call, deps, raw, key);
    },
  };
}
