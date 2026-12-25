/**
 * GitLab ReviewFacade — the review-host capability implemented over the
 * `glab` CLI's REST passthrough (`glab api`, the `gh api` analog). The
 * domain mapping: MR discussions are threads, head-pipeline jobs+bridges
 * are checks, diff versions are reviewed SHAs.
 */
import { gitTry, gitTryAsync, pooled } from '@broject/core';
import type {
  ApprovalVerdict,
  CheckInfo,
  MergedPr,
  MergedPrInfo,
  MergedPrQuery,
  MergedPrScan,
  PrLabelOp,
  PrMeta,
  PrTarget,
  ReviewFacade,
  ReviewNote,
  ReviewThread,
  ScanOpts,
} from '@broject/core';
import type { GlabOpts } from './glab.ts';
import { glab, glabJson, glabJsonAsync, glabPaged, glabPagedAsync, glabTry } from './glab.ts';

// `repo` is a project path — GitLab nests (group/sub/project), so it is
// opaque here and URL-encoded once at the API boundary.
const api = (repo: string, path: string): string => `projects/${encodeURIComponent(repo)}/${path}`;

/** The approvals endpoint's payload — `approved` is the aggregate
 *  verdict, `approved_by[].user` the per-actor identity the human
 *  filter needs (GitLab marks service/project bots with `bot: true`;
 *  the generated `project_N_bot_*`/`group_N_bot_*`/`*[bot]` usernames
 *  still read as bots when the flag is absent), and `sha` the head the
 *  verdict was read against. What it does NOT expose is per-reviewer
 *  decisions — a 'request changes' veto can't be read here; on this
 *  host the standing-objection veto is the gate's openThreads count
 *  (a reviewer's objection lands as an unresolved resolvable
 *  discussion), which blocks before this probe is even consulted. */
type ApprovalsDoc = {
  approved?: boolean;
  approved_by?: { user?: { bot?: boolean; username?: string } }[];
  sha?: string;
};

const approvalsArgs = (t: PrTarget): string[] => [
  'api',
  api(t.repo, `merge_requests/${t.pr}/approvals`),
];

/** 'approved by a trusted human' — the aggregate verdict counts
 *  bot/service approvals, so act.requireApproval keeps only non-bot
 *  approvers (and only `approvers` logins when the allowlist is set).
 *  Per-approval SHAs are not exposed: current-head binding is the
 *  project's reset-approvals-on-push rule — the documented
 *  server-side boundary, same class as branch protection. The probe
 *  still reports the doc's `sha` when the host sends it, so the state
 *  fetch can refuse a verdict read against a moved head. */
function approvalVerdict(res: ApprovalsDoc, approvers: readonly string[]): ApprovalVerdict {
  const trusted = new Set(approvers.map(a => a.trim().toLowerCase()).filter(a => a !== ''));
  const records = res.approved_by ?? [];
  // `bot !== true` alone can't prove human — a service account whose
  // record lacks the flag is indistinguishable from a person, so the
  // generated bot usernames fail closed too; the allowlist stays the
  // real boundary for everything else
  const humans = records.filter(
    a => a.user?.bot !== true && typeof a.user?.username === 'string' && !isBotName(a.user.username)
  );
  const qualifying = humans.filter(a => {
    const login = a.user?.username?.toLowerCase() ?? '';
    return trusted.size === 0 || trusted.has(login);
  });
  // one payload answers both probes: the aggregate pre-filter verdict
  // (reviewDecision) plus the bound head — absent fields stay absent
  // rather than deep-equal-breaking undefined keys
  const base: Pick<ApprovalVerdict, 'hostApproved' | 'headSha'> = {
    hostApproved: res.approved === true && records.length > 0,
    ...(res.sha !== undefined ? { headSha: res.sha } : {}),
  };
  if (res.approved === true && qualifying.length > 0) {
    return { approved: true, ...base };
  }
  if (humans.length === 0) {
    return {
      approved: false,
      ...base,
      reason: records.length === 0 ? 'no attributable approvals' : 'bot-only approvals',
    };
  }
  if (qualifying.length === 0) {
    return { approved: false, ...base, reason: 'approvals only from logins outside act.approvers' };
  }
  return {
    approved: false,
    ...base,
    reason: 'approval rules unmet — the MR is not fully approved',
  };
}

// --- repo / host ------------------------------------------------------------

function remoteUrl(dir: string): string | undefined {
  const r = gitTry(['-C', dir, 'remote', 'get-url', 'origin']);
  return r.code === 0 && r.out.trim() !== '' ? r.out.trim() : undefined;
}

/** A capture a static regex shape guarantees. Indexing is unchecked in
 *  this repo's TypeScript config, so the invariant is explicit and fails
 *  loud rather than smuggling a non-null assertion through the scanner. */
function regexCapture(m: RegExpExecArray, index: number, pattern: string): string {
  const value = m.at(index);
  if (value === undefined) {
    throw new Error(`${pattern}: regex capture ${index} missing`);
  }
  return value;
}

/** host + path split for GitLab remotes — https, ssh:// and scp-style
 *  `git@host:path.git`. Nested groups keep their slashes; an ssh://
 *  `user@` prefix is not part of the host; the port, when present,
 *  stays on the host so self-hosted URLs still build. */
function remoteParts(url: string): { host: string; path: string } | null {
  const m =
    /^(?:https?|ssh):\/\/([^/]+)\/(.+?)\/?$/i.exec(url) ?? /^[^@\s]+@([^:/]+):(.+?)\/?$/.exec(url);
  if (!m) {
    return null;
  }
  const host = regexCapture(m, 1, 'remote');
  const path = regexCapture(m, 2, 'remote');
  return { host: host.replace(/^[^@]+@/, '').toLowerCase(), path: path.replace(/\.git$/, '') };
}

/** The GitLab host a dir points at — the origin remote's authority, the
 *  user's GITLAB_HOST (a URL or bare host) when there is no remote, else
 *  gitlab.com. */
export function hostFor(dir: string): string {
  const url = remoteUrl(dir);
  const parts = url === undefined ? null : remoteParts(url);
  const envHost = process.env.GITLAB_HOST?.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return parts?.host ?? envHost ?? 'gitlab.com';
}

// --- MR rows -----------------------------------------------------------------

/** Terminal-state gate for a scanned MR — merged rows carry merged_at,
 *  closed-unmerged rows carry state=closed + a closed_at stamp (an
 *  undated close would poison downstream date sorting). */
const scannableMr = (mr: MrRow): boolean => {
  const state = (mr.state ?? '').toUpperCase();
  if (state === 'MERGED') {
    return mr.merged_at != null;
  }
  return state === 'CLOSED' && mr.closed_at != null;
};

interface MrRow {
  iid: number;
  state?: string; // opened | locked | merged | closed
  draft?: boolean;
  work_in_progress?: boolean;
  title?: string;
  web_url?: string;
  sha?: string; // head sha
  source_branch?: string;
  target_branch?: string;
  merge_status?: string; // pre-15.6 compute flag
  detailed_merge_status?: string; // 15.6+ verdict
  labels?: string[];
  /** MR description — the bro trailer's carrier (spec bro-c650l). */
  description?: string;
  updated_at?: string | null;
  merged_at?: string | null;
  closed_at?: string | null;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  /** Current diff refs — a note whose position.head_sha differs from
   *  diff_refs.head_sha is on an old diff = outdated. */
  diff_refs?: { head_sha?: string };
  author?: { username?: string };
}

const toState = (s: string | undefined): string =>
  s === 'opened' || s === 'locked' ? 'OPEN' : (s ?? 'unknown').toUpperCase();

/** `detailed_merge_status` conflates conflicts with workflow blocks (CI
 *  pending, missing approvals, unresolved discussions). The facade's
 *  `mergeable` only answers "does it conflict" — the rest gate via their
 *  own signals — so anything non-conflict that finished computing maps
 *  to MERGEABLE. */
function toMergeable(mr: MrRow): string {
  const d = mr.detailed_merge_status;
  if (d) {
    if (d === 'conflict') {
      return 'CONFLICTING';
    }
    if (d === 'checking' || d === 'unchecked' || d === 'broken_status') {
      return 'UNKNOWN';
    }
    return 'MERGEABLE';
  }
  // legacy merge_status — the pre-detailed_compute flag
  const legacy = mr.merge_status ?? '';
  if (legacy === 'can_be_merged') {
    return 'MERGEABLE';
  }
  if (legacy === 'cannot_be_merged') {
    return 'CONFLICTING';
  }
  return 'UNKNOWN';
}

/** `mergeState`'s only read is BEHIND (act wait's update-branch path) —
 *  `need_rebase` is GitLab's BEHIND; `mergeable` reports as CLEAN like
 *  GitHub, everything else passes through uppercased. */
function toMergeState(mr: MrRow): string {
  const d = mr.detailed_merge_status;
  if (d === 'need_rebase') {
    return 'BEHIND';
  }
  if (d === 'mergeable') {
    return 'CLEAN';
  }
  return (d || 'unknown').toUpperCase();
}

const isDraft = (mr: MrRow): boolean =>
  mr.draft === true || mr.work_in_progress === true || /^draft:/i.test(mr.title ?? '');

const toMergedPr = (row: MrRow): MergedPr => ({
  number: row.iid,
  mergedAt: row.merged_at ?? row.closed_at ?? null,
  updatedAt: row.updated_at ?? null,
  author: row.author?.username ?? 'unknown',
  labels: row.labels ?? [],
  headRef: row.source_branch ?? '',
  headSha: row.sha ?? '',
  state: row.state?.toUpperCase(),
  closedAt: row.closed_at ?? null,
});

// --- threads: discussions -----------------------------------------------------

interface GlNote {
  id?: number;
  body?: string;
  type?: string | null;
  resolvable?: boolean;
  resolved?: boolean;
  system?: boolean;
  web_url?: string;
  /** false on diff notes whose line left the diff — GitLab's "outdated".
   *  Not reliably serialized on older GitLab versions, so the
   *  position.head_sha vs diff_refs.head_sha comparison below is the
   *  primary signal and this is the fallback. */
  active?: boolean;
  created_at?: string;
  updated_at?: string;
  author?: { username?: string; name?: string; bot?: boolean };
  position?: {
    new_path?: string;
    old_path?: string;
    new_line?: number | null;
    old_line?: number | null;
    head_sha?: string;
  } | null;
}

interface GlDiscussion {
  id: string;
  individual_note?: boolean;
  notes?: GlNote[];
}

/** Project/group bot usernames are `project_<id>_bot_<suffix>` /
 *  `group_<id>_bot_<suffix>`; GitHub-style `[bot]` names show up on
 *  mirrored apps too. */
const isBotName = (username: string): boolean =>
  /^(?:project|group)_\d+_bot(?:_|$)/.test(username) || username.endsWith('[bot]');

/** Thread ids are COMPOSITE — `repo/iid/discussion-id`. GitHub's node ids
 *  are globally addressable; a GitLab discussion needs its project and MR
 *  to resolve, so the opaque-id contract carries the context. `headSha`
 *  is the MR's current diff head (diff_refs.head_sha) — a note pinned to
 *  an older head is outdated; the `active` flag is the fallback when
 *  either sha is absent. */
function toThreads(discussions: GlDiscussion[], t: PrTarget, headSha?: string): ReviewThread[] {
  const out: ReviewThread[] = [];
  for (const d of discussions) {
    const notes = (d.notes ?? []).filter(n => n.system !== true);
    const first = notes.at(0);
    // a resolvable discussion is a review thread; individual notes and
    // unresolvable discussions are MR comments — not threads
    if (d.individual_note === true || first?.resolvable !== true) {
      continue;
    }
    const posHead = first.position?.head_sha;
    const comments = notes.map(n => ({
      author: n.author?.username ?? 'unknown',
      bot: isBotName(n.author?.username ?? ''),
      path: n.position?.new_path ?? n.position?.old_path ?? null,
      line: n.position?.new_line ?? n.position?.old_line ?? null,
      body: n.body ?? '',
      createdAt: n.created_at ?? '',
    }));
    out.push({
      id: `${t.repo}/${t.pr}/${d.id}`,
      resolved: notes.every(n => n.resolvable !== true || n.resolved === true),
      outdated:
        first.active === false ||
        (posHead !== undefined && headSha !== undefined && posHead !== headSha),
      comment: comments[0] ?? null,
      comments,
    });
  }
  return out;
}

/** The exact discussion set `toThreads` skips, projected as top-level MR
 *  note evidence instead. Keeping the predicates mirrored is the contract:
 *  a resolvable discussion never appears here, and this read never changes
 *  what counts as a thread. Note ids are composite for the same reason
 *  thread ids are — GitLab note ids need project + MR context. */
function isTopLevelNoteDiscussion(d: GlDiscussion, first: GlNote | undefined): boolean {
  if (d.individual_note === true) return true;
  return first?.resolvable !== true;
}

function noteAuthorIsBot(n: GlNote, username: string): boolean {
  if (n.author?.bot === true) return true;
  return isBotName(username);
}

function fallbackNoteUrl(
  host: string | undefined,
  t: PrTarget,
  noteId: number | undefined
): string | undefined {
  if (host === undefined || noteId === undefined) return undefined;
  return `https://${host}/${t.repo}/-/merge_requests/${t.pr}#note_${noteId}`;
}

function toNote(t: PrTarget, discussionId: string, n: GlNote, host?: string): ReviewNote {
  const username = n.author?.username ?? 'unknown';
  const url = n.web_url ?? fallbackNoteUrl(host, t, n.id);
  return {
    id: `${t.repo}/${t.pr}/${discussionId}/${n.id ?? 'unknown'}`,
    author: username,
    bot: noteAuthorIsBot(n, username),
    body: n.body ?? '',
    createdAt: n.created_at ?? '',
    ...(n.updated_at === undefined ? {} : { updatedAt: n.updated_at }),
    ...(url === undefined ? {} : { url }),
  };
}

function discussionNotes(d: GlDiscussion, t: PrTarget, host?: string): ReviewNote[] {
  const notes = (d.notes ?? []).filter(n => n.system !== true);
  if (!isTopLevelNoteDiscussion(d, notes.at(0))) return [];
  return notes.map(n => toNote(t, d.id, n, host));
}

function toNotes(discussions: GlDiscussion[], t: PrTarget, host?: string): ReviewNote[] {
  return discussions.flatMap(d => discussionNotes(d, t, host));
}

function parseThreadId(id: string): { repo: string; iid: number; did: string } {
  const m = /^(.+)\/(\d+)\/([\w-]+)$/.exec(id);
  if (!m) {
    throw new Error(`bad thread id "${id}" — expected repo/iid/discussion-id`);
  }
  return {
    repo: regexCapture(m, 1, 'thread id'),
    iid: Number(regexCapture(m, 2, 'thread id')),
    did: regexCapture(m, 3, 'thread id'),
  };
}

// --- checks: pipelines ---------------------------------------------------------

interface PipelineRow {
  id?: number;
  sha?: string;
  status?: string;
}

interface JobRow {
  id?: number;
  name?: string;
  status?: string;
}

const BUCKET: Record<string, string> = {
  success: 'pass',
  failed: 'fail',
  canceled: 'cancel',
  skipped: 'skipping',
  manual: 'skipping',
};
// created | waiting_for_resource | preparing | pending | running |
// scheduled → pending (default)

/** The ReviewFacade bound to a dir — `glab api` runs there so project
 *  resolution follows the facade's repo, and GITLAB_HOST pins the host
 *  so a configured self-hosted instance is hit deterministically even
 *  when glab's own repo detection can't see it. */
export function gitlabReview(dir: string = process.cwd()): ReviewFacade {
  let host: string | undefined;
  const hostOnce = (): string => (host ??= hostFor(dir));
  const gopts = (): GlabOpts => ({ cwd: dir, env: { GITLAB_HOST: hostOnce() } });
  const link = (repo: string, pr: number): string =>
    `[#${pr}](https://${hostOnce()}/${repo}/-/merge_requests/${pr})`;

  // Threads and top-level notes are two projections of the SAME MR
  // discussions document. Share the in-flight page fan-out so a gate probe
  // that reads both projections concurrently pays one host read, not two;
  // the entry dies with the response, so later probes never serve staleness.
  const discussionsInFlight = new Map<string, Promise<GlDiscussion[]>>();
  function mrDiscussions(t: PrTarget): Promise<GlDiscussion[]> {
    const key = `${t.repo}/${t.pr}`;
    const flying = discussionsInFlight.get(key);
    if (flying !== undefined) return flying;
    const promise = glabPagedAsync<GlDiscussion>(
      api(t.repo, `merge_requests/${t.pr}/discussions`),
      gopts()
    ).finally(() => {
      discussionsInFlight.delete(key);
    });
    discussionsInFlight.set(key, promise);
    return promise;
  }

  function getMr(t: PrTarget): MrRow {
    try {
      return glabJson<MrRow>(['api', api(t.repo, `merge_requests/${t.pr}`)], gopts());
    } catch (err) {
      throw new Error(
        `merge request ${link(t.repo, t.pr)}: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  function repoFromRemote(url: string | undefined): string {
    const path = url === undefined ? null : remoteParts(url)?.path;
    if (!path) {
      throw new Error('no GitLab remote — pass GROUP/PROJECT or add an origin remote');
    }
    return path;
  }

  function resolveRepo(positional: string[] = []): string {
    if (positional.length > 0) {
      // positionals join — a nested path arrives as either 'a/b/c' or
      // `a b c`, both mean the same project
      return positional.join('/');
    }
    return repoFromRemote(remoteUrl(dir));
  }

  async function resolveRepoAsync(positional: string[] = []): Promise<string> {
    if (positional.length > 0) {
      return positional.join('/');
    }
    const r = await gitTryAsync(['-C', dir, 'remote', 'get-url', 'origin']);
    const url = r.code === 0 && r.out.trim() !== '' ? r.out.trim() : undefined;
    return repoFromRemote(url);
  }

  function prMeta(t: PrTarget): PrMeta {
    const mr = getMr(t);
    return {
      state: toState(mr.state),
      isDraft: isDraft(mr),
      url: mr.web_url ?? '',
      headSha: mr.sha ?? '',
      headRef: mr.source_branch ?? '',
      baseRef: mr.target_branch ?? '',
      mergeable: toMergeable(mr),
      mergeState: toMergeState(mr),
      mergeSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? undefined,
    };
  }

  function checks(t: PrTarget, _requiredOnly = false): CheckInfo[] {
    // requiredOnly can't narrow: GitLab requiredness is project-level
    // ("pipeline must succeed"), not per-job — every job counts.
    const head = getMr(t).sha ?? '';
    const pipes = glabPaged<PipelineRow>(api(t.repo, `merge_requests/${t.pr}/pipelines`), gopts());
    // the pipeline must belong to the MR's HEAD — pipes[0] could be an
    // older commit, and stale jobs are not the current check state
    const pipe = pipes.find(p => p.sha === head);
    if (!pipe?.id) {
      return [];
    }
    const jobs = glabPaged<JobRow>(
      `projects/${encodeURIComponent(t.repo)}/pipelines/${pipe.id}/jobs`,
      gopts()
    );
    const bridges = glabPaged<JobRow>(
      `projects/${encodeURIComponent(t.repo)}/pipelines/${pipe.id}/bridges`,
      gopts()
    );
    return [...jobs, ...bridges].map(j => ({
      name: j.name ?? `job-${j.id ?? '?'}`,
      state: (j.status ?? 'unknown').toUpperCase(),
      bucket: BUCKET[j.status ?? ''] ?? 'pending',
    }));
  }

  function reviewedShas(t: PrTarget): string[] {
    // MR diff versions — one per push that entered review
    const shas = new Set<string>();
    for (const v of glabPaged<{ head_commit_sha?: string }>(
      api(t.repo, `merge_requests/${t.pr}/versions`),
      gopts()
    )) {
      if (v.head_commit_sha) {
        shas.add(v.head_commit_sha);
      }
    }
    return [...shas];
  }

  async function reviewThreads(t: PrTarget): Promise<ReviewThread[]> {
    // the MR row is fetched for diff_refs.head_sha — the anchor that
    // tells current-diff threads from outdated ones
    const [mr, discussions] = await Promise.all([
      glabJsonAsync<MrRow>(['api', api(t.repo, `merge_requests/${t.pr}`)], gopts()),
      mrDiscussions(t),
    ]);
    return toThreads(discussions, t, mr.diff_refs?.head_sha);
  }

  async function reviewNotes(t: PrTarget): Promise<ReviewNote[]> {
    return toNotes(await mrDiscussions(t), t, hostOnce());
  }

  interface GlCommitRow {
    committed_date?: string;
    created_at?: string;
  }

  const commitPath = (repo: string, sha: string): string =>
    api(repo, `repository/commits/${encodeURIComponent(sha)}`);

  function commitTime(repo: string, sha: string): string | undefined {
    const row = glabJson<GlCommitRow>(['api', commitPath(repo, sha)], gopts());
    return row.committed_date ?? row.created_at;
  }

  async function commitTimeAsync(repo: string, sha: string): Promise<string | undefined> {
    const row = await glabJsonAsync<GlCommitRow>(['api', commitPath(repo, sha)], gopts());
    return row.committed_date ?? row.created_at;
  }

  // --- merged MRs ---------------------------------------------------------------

  function mergedPrInfo(t: PrTarget, mergeSha?: string): MergedPrInfo {
    const mr = getMr(t);
    if (mr.state !== 'merged' && mr.state !== 'closed') {
      throw new Error(`MR ${link(t.repo, t.pr)} is not merged or closed (state=${mr.state})`);
    }
    if (mr.state === 'merged' && !mr.merged_at) {
      throw new Error(`MR ${link(t.repo, t.pr)} is merged but reports no merged_at`);
    }
    const ts = mr.merged_at ?? mr.closed_at ?? '';
    return {
      title: mr.title ?? '',
      url: mr.web_url ?? `https://${hostOnce()}/${t.repo}/-/merge_requests/${t.pr}`,
      mergedAt: ts || '',
      mergeSha: mergeSha || mr.merge_commit_sha || mr.squash_commit_sha || '',
      state: mr.state.toUpperCase(),
      closedAt: mr.closed_at ?? null,
    };
  }

  function listMergedPrs(repo: string, q: MergedPrQuery): MergedPr[] {
    const state = q.state ?? 'merged';
    // merged|closed|all are already GitLab's own state values
    const glState = state;
    let endpoint = api(repo, `merge_requests?state=${glState}&order_by=updated_at`);
    if (q.author) {
      endpoint += `&author_username=${encodeURIComponent(q.author)}`;
    }
    if (q.label) {
      endpoint += `&labels=${encodeURIComponent(q.label)}`;
    }
    if (q.mergedSince && state === 'merged') {
      // server-side cutoff — the list caps by updated_at, so a
      // merged_at filter applied after the cap would lose eligible MRs
      endpoint += `&merged_after=${encodeURIComponent(q.mergedSince)}`;
    } else if (q.mergedSince) {
      // 'closed'/'all': updated_at covers closed-unmerged and merged
      // rows alike — merged_after would exclude the closed half of 'all'
      endpoint += `&updated_after=${encodeURIComponent(q.mergedSince)}`;
    }
    const rows = glabPaged<MrRow>(endpoint, { ...gopts(), limit: q.limit ?? 100 });
    if (state === 'merged') {
      return rows
        .filter((row): row is MrRow & { merged_at: string } => row.merged_at != null)
        .map(r => toMergedPr({ ...r, merged_at: r.merged_at }));
    }
    if (state === 'closed') {
      return rows.filter(row => row.state !== 'merged').map(toMergedPr);
    }
    // 'all' adds open/locked MRs — the facade contract is terminal
    // states only, so drop them here rather than in every caller
    return rows.filter(row => row.state === 'closed' || row.state === 'merged').map(toMergedPr);
  }

  /** One named-id fetch → MergedPr | null (warned skips). `acceptClosed`
   *  widens the accepted terminal states to include closed-unmerged. */
  function explicitMergedPr(repo: string, number: number, acceptClosed: boolean): MergedPr | null {
    const mr = getMr({ repo, pr: number });
    if (mr.state === 'merged') {
      if (!mr.merged_at) {
        console.error(
          `warning: MR ${link(repo, number)} is merged but missing merged_at — skipped`
        );
        return null;
      }
      return toMergedPr({ ...mr, merged_at: mr.merged_at } as MrRow);
    }
    if (mr.state === 'closed' && acceptClosed) {
      // closed-unmerged — harvestable for debt
      return toMergedPr(mr);
    }
    console.error(`warning: MR ${link(repo, number)} is not merged — skipped`);
    return null;
  }

  function explicitMergedPrs(
    repo: string,
    ids: number[],
    state?: MergedPrQuery['state']
  ): MergedPr[] {
    const out: MergedPr[] = [];
    const failures: unknown[] = [];
    // ids are the selection — `state` only widens which terminal states
    // are accepted: 'closed'/'all' also admit closed-unmerged MRs while
    // the default keeps the merged-only contract for callers that mean
    // "merged" (judge replay, cleanup).
    const acceptClosed = state === 'closed' || state === 'all';
    // Dedup at the facade — duplicate ids would produce duplicate rows
    // that double-count in consumer aggregations.
    const unique = [...new Set(ids)];
    for (const number of unique) {
      try {
        const row = explicitMergedPr(repo, number, acceptClosed);
        if (row !== null) {
          out.push(row);
        }
      } catch (err) {
        failures.push(err);
        console.error(
          `warning: MR ${link(repo, number)} fetch failed — ` +
            `${err instanceof Error ? err.message : err}`
        );
      }
    }
    // Every fetch failing is one outage (auth, network, repo gone, no
    // glab on PATH), not N unmerged MRs — an empty return would read as
    // "all ids unmerged" and silently empty the caller's selection.
    if (failures.length > 0 && failures.length === unique.length) {
      const first = failures[0];
      throw new Error(
        `all ${unique.length} MR fetch(es) failed: ` +
          (first instanceof Error ? first.message : String(first))
      );
    }
    return out;
  }

  function mergedPrs(repo: string, q: MergedPrQuery = {}): MergedPr[] {
    if (q.ids !== undefined) {
      return explicitMergedPrs(repo, q.ids, q.state);
    }
    return listMergedPrs(repo, q);
  }

  // --- bulk probes ----------------------------------------------------------------

  /** One MR → MergedPrScan | null. Non-terminal MRs stay out —
   *  merged rows carry merged_at, closed-unmerged rows carry
   *  state=closed + a closed_at stamp (an undated close would poison
   *  downstream date sorting); the caller's serial path reports them. */
  async function scanOneMr(t: PrTarget): Promise<MergedPrScan | null> {
    const mr = await glabJsonAsync<MrRow>(['api', api(t.repo, `merge_requests/${t.pr}`)], gopts());
    if (!scannableMr(mr)) {
      return null;
    }
    const threads = toThreads(
      await glabPagedAsync<GlDiscussion>(
        api(t.repo, `merge_requests/${t.pr}/discussions`),
        gopts()
      ),
      t,
      mr.diff_refs?.head_sha
    );
    return {
      info: {
        title: mr.title ?? '',
        url: mr.web_url ?? `https://${hostOnce()}/${t.repo}/-/merge_requests/${t.pr}`,
        mergedAt: mr.merged_at ?? mr.closed_at ?? '',
        mergeSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? '',
        state: mr.state?.toUpperCase(),
        closedAt: mr.closed_at ?? null,
      },
      threads,
      labels: mr.labels ?? [],
      updatedAt: mr.updated_at ?? null,
    };
  }

  /** Pooled REST probe — GitLab has no aliased bulk query, but the pool
   *  still overlaps each MR's meta+discussions pair. Misses stay out of
   *  the map — the caller's serial per-MR path reports them properly. */
  async function scanMergedPrs(
    targets: PrTarget[],
    opts?: ScanOpts
  ): Promise<Map<number, MergedPrScan>> {
    const out = new Map<number, MergedPrScan>();
    let done = 0;
    await pooled(targets, opts?.concurrency ?? 4, async t => {
      try {
        const scan = await scanOneMr(t);
        if (scan !== null) {
          out.set(t.pr, scan);
        }
      } catch (err) {
        console.error(
          `warning: bulk scan of ${link(t.repo, t.pr)} failed — ` +
            `${err instanceof Error ? err.message : err}`
        );
      } finally {
        done += 1;
        opts?.onProgress?.(done, targets.length);
      }
    });
    return out;
  }

  /** Pooled label writes — one PUT does add+remove and its response IS
   *  the MR, so post-write `updated_at` needs no re-query. Missing keys
   *  are failed writes. */
  async function labelPrs(
    ops: PrLabelOp[],
    opts?: { concurrency?: number }
  ): Promise<Map<number, string | null>> {
    const out = new Map<number, string | null>();
    await pooled(ops, opts?.concurrency ?? 4, async op => {
      const args = ['api', '-X', 'PUT', api(op.t.repo, `merge_requests/${op.t.pr}`)];
      if (op.add.length > 0) {
        args.push('-f', `add_labels=${op.add.join(',')}`);
      }
      if (op.remove.length > 0) {
        args.push('-f', `remove_labels=${op.remove.join(',')}`);
      }
      try {
        const mr = await glabJsonAsync<MrRow>(args, gopts());
        out.set(op.t.pr, mr.updated_at ?? null);
      } catch (err) {
        // a failed write leaves the MR unlabeled — next collect rescans it
        console.error(
          `warning: label write on ${link(op.t.repo, op.t.pr)} failed — ` +
            `${err instanceof Error ? err.message : err}`
        );
      }
    });
    return out;
  }

  return {
    refIdentity: {
      host: hostOnce(),
      sameHost: (left: string, right: string): boolean =>
        left.toLowerCase() === right.toLowerCase(),
      sameRepo: (left: string, right: string): boolean => left === right,
    },
    resolveRepo,
    resolveRepoAsync,
    prLink: link,
    currentPr() {
      // GitLab allows at most one open MR per source→target pair; the
      // most recently updated open MR for the checked-out branch is the
      // answer, else the latest in any state (callers check state).
      try {
        const b = gitTry(['-C', dir, 'branch', '--show-current']);
        const branch = b.code === 0 ? b.out.trim() : '';
        if (branch === '') {
          return null;
        }
        const repo = resolveRepo([]);
        const enc = encodeURIComponent(branch);
        const open = glabJson<MrRow[]>(
          [
            'api',
            api(
              repo,
              `merge_requests?source_branch=${enc}&state=opened&order_by=updated_at&per_page=1`
            ),
          ],
          gopts()
        );
        const mr =
          open.at(0) ??
          glabJson<MrRow[]>(
            [
              'api',
              api(repo, `merge_requests?source_branch=${enc}&order_by=updated_at&per_page=1`),
            ],
            gopts()
          ).at(0);
        if (!mr) {
          return null;
        }
        return { pr: mr.iid, state: toState(mr.state), url: mr.web_url ?? '' };
      } catch {
        return null;
      }
    },
    prsForBranch(branch, state) {
      return glabPaged<MrRow>(
        api(
          resolveRepo([]),
          `merge_requests?source_branch=${encodeURIComponent(branch)}&state=${state === 'all' ? 'all' : 'opened'}`
        ),
        gopts()
      ).map(m => m.iid);
    },
    async prsForBranchAsync(branch, state) {
      const rows = await glabPagedAsync<MrRow>(
        api(
          await resolveRepoAsync([]),
          `merge_requests?source_branch=${encodeURIComponent(branch)}&state=${state === 'all' ? 'all' : 'opened'}`
        ),
        gopts()
      );
      return rows.map(m => m.iid);
    },
    openPrs(repo) {
      return glabPaged<MrRow>(
        // `sort=desc` makes the facade's most-recently-updated-first
        // order explicit instead of riding the API default
        api(repo, 'merge_requests?state=opened&order_by=updated_at&sort=desc'),
        // the fleet ceiling and orphan reconcile count this listing as
        // complete — bound it high enough that a real fleet never hits
        // the cap (still bounded, never an unbounded page loop)
        { ...gopts(), limit: 10_000 }
      ).map(m => ({ pr: m.iid, headRef: m.source_branch ?? '' }));
    },
    parsePrRef(text) {
      // no `new RegExp(dynamic)` — a non-literal constructor trips the
      // Codacy gate (and the host needs no escaping when it is matched
      // with indexOf, not interpolated into a pattern): locate the raw
      // host case-insensitively, then parse the tail with a literal.
      const marker = `${hostOnce()}/`;
      const lower = text.toLowerCase();
      const needle = marker.toLowerCase();
      const tail = /^([\w./-]+?)\/-\/merge_requests\/(\d+)/i;
      for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + 1)) {
        const m = tail.exec(text.slice(at + marker.length));
        if (m) {
          return { repo: regexCapture(m, 1, 'MR ref'), pr: Number(regexCapture(m, 2, 'MR ref')) };
        }
      }
      return null;
    },
    prMeta,
    reviewDecision(t) {
      // GitLab has no single reviewDecision field — the approvals
      // endpoint reports the verdict, and an unanswerable read stays
      // "not approved", never a pass. `approved: true` with an EMPTY
      // approved_by means "no approvals required", not a review — the
      // verdict needs an actual approver (bro-3vy93)
      try {
        const res = glabJson<ApprovalsDoc>(approvalsArgs(t), gopts());
        return res.approved === true && (res.approved_by?.length ?? 0) > 0 ? 'APPROVED' : undefined;
      } catch {
        return undefined;
      }
    },
    async reviewDecisionAsync(t) {
      try {
        const res = await glabJsonAsync<ApprovalsDoc>(approvalsArgs(t), gopts());
        return res.approved === true && (res.approved_by?.length ?? 0) > 0 ? 'APPROVED' : undefined;
      } catch {
        return undefined;
      }
    },
    humanApproved(t, opts) {
      // the aggregate `approved` counts bot/service accounts — a human
      // sign-off needs at least one approved_by entry whose user is not
      // flagged bot (absent flag reads as a normal account); a failed
      // read is 'unanswerable', which the gate never reads as a pass
      try {
        const res = glabJson<ApprovalsDoc>(approvalsArgs(t), gopts());
        return approvalVerdict(res, opts?.approvers ?? []);
      } catch {
        return { approved: false, reason: 'unanswerable — approvals probe failed' };
      }
    },
    async humanApprovedAsync(t, opts) {
      try {
        const res = await glabJsonAsync<ApprovalsDoc>(approvalsArgs(t), gopts());
        return approvalVerdict(res, opts?.approvers ?? []);
      } catch {
        return { approved: false, reason: 'unanswerable — approvals probe failed' };
      }
    },
    mergedPrInfo,
    mergedPrs,
    scanMergedPrs,
    labelPrs,
    checks,
    checkAnnotations() {
      // GitLab jobs have no annotations endpoint — an absent key already
      // means exactly that in the contract, so the map stays empty.
      return new Map<string, number | null>();
    },
    reviewedShas,

    prFiles(t) {
      // the MR's current diff list — a rename reports BOTH paths so a
      // code→docs rename still counts as touching code
      const files = glabPaged<{ new_path?: string; old_path?: string }>(
        api(t.repo, `merge_requests/${t.pr}/diffs`),
        gopts()
      );
      return files.flatMap(f => [
        ...new Set(
          [f.new_path, f.old_path].filter((p): p is string => typeof p === 'string' && p !== '')
        ),
      ]);
    },
    reviewThreads,
    reviewNotes,
    commitTime,
    commitTimeAsync,
    labels(t) {
      return getMr(t).labels ?? [];
    },
    prUpdatedAt(t) {
      return getMr(t).updated_at ?? null;
    },
    prBody(t) {
      return getMr(t).description ?? '';
    },
    updatePrBody(t, body) {
      glab(
        ['api', '-X', 'PUT', api(t.repo, `merge_requests/${t.pr}`), '-f', `description=${body}`],
        gopts()
      );
    },
    createLabel(repo, name, color) {
      const res = glabTry(
        ['api', '-X', 'POST', api(repo, 'labels'), '-f', `name=${name}`, '-f', `color=${color}`],
        gopts()
      );
      if (res.code === 0) {
        return;
      }
      // idempotent — "already exists" updates in place via the label
      // resource (name doubles as label_id); the collection-route PUT
      // is deprecated. A real failure surfaces through the PUT's error.
      if (/already|409|taken/i.test(`${res.err} ${res.out}`)) {
        glab(
          [
            'api',
            '-X',
            'PUT',
            api(repo, `labels/${encodeURIComponent(name)}`),
            '-f',
            `color=${color}`,
          ],
          gopts()
        );
        return;
      }
      throw new Error(`glab api failed: ${res.err}`);
    },
    addLabel(t, label) {
      glab(
        ['api', '-X', 'PUT', api(t.repo, `merge_requests/${t.pr}`), '-f', `add_labels=${label}`],
        gopts()
      );
    },
    removeLabel(t, label) {
      // ensure-absent — remove_labels on an MR without it is a no-op
      glab(
        ['api', '-X', 'PUT', api(t.repo, `merge_requests/${t.pr}`), '-f', `remove_labels=${label}`],
        gopts()
      );
    },
    resolveThread(id, unresolve = false) {
      const t = parseThreadId(id);
      glab(
        [
          'api',
          '-X',
          'PUT',
          api(t.repo, `merge_requests/${t.iid}/discussions/${t.did}`),
          '-f',
          `resolved=${unresolve ? 'false' : 'true'}`,
        ],
        gopts()
      );
    },
    replyThread(id, body) {
      const t = parseThreadId(id);
      glab(
        [
          'api',
          '-X',
          'POST',
          api(t.repo, `merge_requests/${t.iid}/discussions/${t.did}/notes`),
          '-f',
          `body=${body}`,
        ],
        gopts()
      );
    },
    retargetPr(t, base) {
      return (
        glabTry(
          [
            'api',
            '-X',
            'PUT',
            api(t.repo, `merge_requests/${t.pr}`),
            '-f',
            `target_branch=${base}`,
          ],
          gopts()
        ).code === 0
      );
    },
    closePr(t) {
      glab(
        ['api', '-X', 'PUT', api(t.repo, `merge_requests/${t.pr}`), '-f', 'state_event=close'],
        gopts()
      );
    },
    updateBranch(t, expectedHeadSha) {
      // the rebase endpoint takes no expected-sha param — check the head
      // first; a moved head is a refusal. The rebase itself is accepted
      // async (202): the caller re-polls state either way.
      try {
        if ((getMr(t).sha ?? '') !== expectedHeadSha) {
          return false;
        }
      } catch {
        return false;
      }
      return (
        glabTry(['api', '-X', 'PUT', api(t.repo, `merge_requests/${t.pr}/rebase`)], gopts())
          .code === 0
      );
    },
    mergePr(t, opts) {
      const args = [
        'api',
        '-X',
        'PUT',
        api(t.repo, `merge_requests/${t.pr}/merge`),
        '-f',
        `sha=${opts.expectedHeadSha}`, // moved head → 409, fails closed
      ];
      // the merge endpoint takes `squash` but no merge-method param —
      // merge-vs-rebase is project config (merge_method there), so
      // non-squash methods land the project's way.
      if (opts.method === 'squash') {
        args.push('-f', 'squash=true');
      }
      if (opts.deleteBranch) {
        args.push('-f', 'should_remove_source_branch=true');
      }
      // no admin analog — GitLab's merge API applies project rules
      console.log(glab(args, gopts()));
      // auto-merge accepts an MR without landing it — only the
      // authoritative state tells the caller what actually happened
      const after = getMr(t);
      return toState(after.state);
    },
  };
}
