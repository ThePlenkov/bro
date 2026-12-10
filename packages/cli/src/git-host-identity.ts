/**
 * Host-identity seam for work-branch pushes (bro-16l). A push to a
 * github host declines commits carrying an identity the pushing account
 * keeps private ("push declined due to email privacy restrictions"); a
 * push to a gitlab host refuses the opposite way — only verified emails
 * are accepted. Both hosts reject AFTER the commits exist, so the seam
 * detects the host's identity policy and either stamps the host identity
 * or fails the push with the conversion guidance, before the network
 * round-trip. Emails never reach this seam's output: SHAs and remedy
 * commands only, so the guidance stays paste-safe on public hosts.
 */
import { spawnSync } from 'node:child_process';
import { ghTry, gitTry } from '@broject/core';
import { remoteHost } from './commands/watch-clock.ts';

export type HostKind = 'github' | 'gitlab';

export interface ProcResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** One tolerant runner for every probe the seam makes — tests script it;
 *  production binds each tool to its codebase-owned spawn seam. */
export type HostRun = (tool: 'git' | 'gh' | 'glab', args: string[]) => ProcResult;

export interface HostIdentity {
  readonly name: string;
  readonly email: string;
}

export interface HostPolicy {
  readonly kind: HostKind;
  /** the remote's hostname — the noreply domain derives from it */
  readonly host: string;
  /** emails this host accepts from this account */
  readonly safe: readonly string[];
  /** the identity to stamp into worktree-local config */
  readonly identity: HostIdentity;
  /** which commits a host judges: github declines only the pushing
   *  account's own private identities, gitlab refuses the whole pack on
   *  any unverified committer */
  readonly scope: 'self' | 'pack';
}

export interface PushedCommit {
  readonly sha: string;
  readonly author: string;
  readonly committer: string;
}

export interface OffendingCommit {
  readonly sha: string;
  /** which identity sides offended — author, committer, or both */
  readonly sides: string;
}

/** The deliberate escape hatch — a heuristic guard must be overridable
 *  per push, not by editing code. */
export const IDENTITY_GUARD_ALLOW_ENV = 'BRO_IDENTITY_GUARD';

const NOREPLY_MARK = '@users.noreply.';

/** Classify a remote URL's host. Unclassified hosts (self-hosted forges,
 *  bare paths) resolve no policy and every seam here skips silently. */
export function hostKindOf(url: string): HostKind | undefined {
  return hostKind(remoteHost(url));
}

export function hostKind(host: string | undefined): HostKind | undefined {
  if (host === undefined) {
    return undefined;
  }
  if (host.includes('github')) {
    return 'github';
  }
  if (host.includes('gitlab')) {
    return 'gitlab';
  }
  return undefined;
}

/** The cli's own gitlab probe — @broject/gitlab's glabTry is not on the
 *  package's public surface (exports map carries the root only), and
 *  widening that export is outside this bead's allowed paths. Same
 *  contract as the connector's probe: user-installed CLI, PATH lookup;
 *  GITLAB_HOST pins the remote's instance so self-hosted setups are hit
 *  deterministically. */
function glabProbe(args: string[], cwd: string, host: string | undefined): ProcResult {
  const proc = spawnSync('glab', args, {
    // NOSONAR — user-installed CLI; PATH lookup is the contract (same as gh)
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
    env: host === undefined ? undefined : { ...process.env, GITLAB_HOST: host },
  });
  return {
    code: proc.status ?? 1,
    out: proc.stdout || '',
    err: (proc.stderr || '').trim(),
  };
}

/** Production runner — git probes run inside the worktree, gh resolves
 *  its own host off the repo remotes, glab pins GITLAB_HOST to the
 *  remote's hostname so self-hosted instances are hit deterministically. */
export function hostRun(cwd: string, remote: string): HostRun {
  return (tool, args) => {
    if (tool === 'git') {
      return gitTry(['-C', cwd, ...args]);
    }
    if (tool === 'gh') {
      return ghTry(args, cwd);
    }
    const url = gitTry(['-C', cwd, 'remote', 'get-url', remote]).out.trim();
    return glabProbe(args, cwd, remoteHost(url));
  };
}

/** The host's identity policy, or undefined when the host CLI probe
 *  cannot resolve one — undefined always means the caller skips. */
export function resolveHostPolicy(
  kind: HostKind,
  host: string,
  run: HostRun
): HostPolicy | undefined {
  return kind === 'github' ? githubPolicy(host, run) : gitlabPolicy(host, run);
}

function githubPolicy(host: string, run: HostRun): HostPolicy | undefined {
  const user = probeJson(run('gh', ['api', 'user']).out);
  const id = user?.id;
  const login = user?.login;
  if (typeof id !== 'number' || typeof login !== 'string' || login === '') {
    return undefined;
  }
  const noreply = `${id}+${login}@users.noreply.${host}`;
  const publicEmail = user?.email;
  return {
    kind: 'github',
    host,
    safe:
      typeof publicEmail === 'string' && publicEmail.includes('@')
        ? [noreply, publicEmail]
        : [noreply],
    identity: { name: login, email: noreply },
    scope: 'self',
  };
}

function gitlabPolicy(host: string, run: HostRun): HostPolicy | undefined {
  const user = probeJson(run('glab', ['api', 'user']).out);
  const id = user?.id;
  const username = user?.username;
  const email = user?.email;
  if (
    typeof id !== 'number' ||
    typeof username !== 'string' ||
    username === '' ||
    typeof email !== 'string' ||
    !email.includes('@')
  ) {
    return undefined;
  }
  return {
    kind: 'gitlab',
    host,
    safe: [email, `${id}-${username}@users.noreply.${host}`],
    identity: { name: username, email },
    scope: 'pack',
  };
}

function probeJson(out: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(out);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Membership in the host's accepted set — the exact safe list plus the
 *  host's own noreply form (suffix match covers legacy noreply shapes;
 *  a foreign host's noreply never matches). */
export function isSafeEmail(policy: HostPolicy, email: string): boolean {
  return policy.safe.includes(email) || email.endsWith(`${NOREPLY_MARK}${policy.host}`);
}

/** Every identity this clone configures — the pusher's own identities,
 *  the only ones a github host can be told about. */
export function readLocalEmails(run: HostRun): string[] {
  const res = run('git', ['config', '--get-all', 'user.email']);
  if (res.code !== 0) {
    return [];
  }
  return res.out
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
}

/** The commits a push of HEAD would transfer — the range against the
 *  first existing ref of the remote branch, the remote HEAD target, or
 *  main/master on the remote; an empty list means nothing to judge. */
export function readPushedCommits(run: HostRun, base: string): PushedCommit[] {
  const log = run('git', ['log', '--format=%H%x09%ae%x09%ce', `${base}..HEAD`]);
  if (log.code !== 0) {
    return [];
  }
  return log.out.split('\n').flatMap(line => {
    const commit = parseCommitRow(line);
    return commit === undefined ? [] : [commit];
  });
}

function parseCommitRow(line: string): PushedCommit | undefined {
  const parts = line.split('\t');
  if (parts.length < 3 || parts[0] === '') {
    return undefined;
  }
  return { sha: parts[0], author: parts[1], committer: parts[2] };
}

/** The ref the push range runs against, resolved in the same order the
 *  push target would resolve — an unresolvable range invents nothing. */
function pushRangeRef(run: HostRun, remote: string): string | undefined {
  const branch = firstLine(run('git', ['branch', '--show-current']).out);
  const candidates = branch === '' ? [] : [`refs/remotes/${remote}/${branch}`];
  const head = firstLine(run('git', ['symbolic-ref', `refs/remotes/${remote}/HEAD`]).out);
  if (head !== '') {
    candidates.push(head);
  }
  candidates.push(`refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`);
  return candidates.find(ref => run('git', ['rev-parse', '--verify', '--quiet', ref]).code === 0);
}

const SIDES = ['author', 'committer'] as const;
type Side = (typeof SIDES)[number];

function judgedSides(policy: HostPolicy): readonly Side[] {
  return policy.scope === 'self' ? SIDES : ['committer'];
}

function offends(policy: HostPolicy, ownEmails: readonly string[], email: string): boolean {
  return policy.scope === 'self'
    ? ownEmails.includes(email) && !isSafeEmail(policy, email)
    : !isSafeEmail(policy, email);
}

/** An explicit side-to-identity hop — no computed property access on the
 *  commit row (object-injection sinks are scanner findings). */
function sideEmail(commit: PushedCommit, side: Side): string {
  return side === 'author' ? commit.author : commit.committer;
}

function offendingSides(
  policy: HostPolicy,
  ownEmails: readonly string[],
  commit: PushedCommit
): string | undefined {
  const bad = judgedSides(policy).filter(side =>
    offends(policy, ownEmails, sideEmail(commit, side))
  );
  return bad.length === 0 ? undefined : bad.join('+');
}

/** The commits the host would decline, in push order. */
export function offPolicyCommits(
  policy: HostPolicy,
  ownEmails: readonly string[],
  commits: readonly PushedCommit[]
): OffendingCommit[] {
  return commits.reduce<OffendingCommit[]>((acc, commit) => {
    const sides = offendingSides(policy, ownEmails, commit);
    if (sides !== undefined) {
      acc.push({ sha: commit.sha, sides });
    }
    return acc;
  }, []);
}

/** The fail-fast push guard: undefined = the push may proceed, a string
 *  = the guidance the push seam must throw. Every unresolvable input
 *  (override, unclassified host, unresolvable policy or range) skips. */
export type PushGuard = (cwd: string, remote: string) => string | undefined;

/** The remote's classification plus its resolved policy — every seam
 *  consumer shares the same remote-read, classify, resolve window;
 *  undefined = the remote does not classify and the caller skips. */
function resolveRemote(
  run: HostRun,
  remote: string
): { kind: HostKind; host: string; policy: HostPolicy | undefined } | undefined {
  const url = firstLine(run('git', ['remote', 'get-url', remote]).out);
  const kind = hostKindOf(url);
  if (kind === undefined) {
    return undefined;
  }
  const host = remoteHost(url) ?? '';
  return { kind, host, policy: resolveHostPolicy(kind, host, run) };
}

export function guardWorkBranchPush(
  cwd: string,
  remote: string,
  run: HostRun = hostRun(cwd, remote)
): string | undefined {
  // destructured so the env read stays a literal key (object-injection
  // scanner) — keep the name in lockstep with IDENTITY_GUARD_ALLOW_ENV
  const { BRO_IDENTITY_GUARD: allowOverride } = process.env;
  if (allowOverride === 'allow') {
    return undefined;
  }
  const remoteState = resolveRemote(run, remote);
  if (remoteState === undefined || remoteState.policy === undefined) {
    return undefined;
  }
  const { policy } = remoteState;
  const base = pushRangeRef(run, remote);
  if (base === undefined) {
    return undefined;
  }
  const commits = readPushedCommits(run, base);
  if (commits.length === 0) {
    return undefined;
  }
  const own = policy.scope === 'self' ? readLocalEmails(run) : [];
  const offenders = offPolicyCommits(policy, own, commits);
  if (offenders.length === 0) {
    return undefined;
  }
  return pushRefusal(policy, remote, base, offenders);
}

function pushRefusal(
  policy: HostPolicy,
  remote: string,
  base: string,
  offenders: OffendingCommit[]
): string {
  const shas = offenders.map(offender => offender.sha.slice(0, 12)).join(', ');
  const lines = [
    `push refused by the identity guard: ${policy.host} would decline these commits`,
    `offending commit(s) [${shas}] — ${offenderNote(policy)}`,
    'remedy — run in the pushed worktree: stamp the host identity, convert the range, push again:',
    `  git config user.email ${stampEmail(policy)}`,
    `  git rebase --exec 'git commit --amend --reset-author --no-edit' ${base}`,
    `  git push --set-upstream ${remote} HEAD`,
    `deliberate override (this push only): ${IDENTITY_GUARD_ALLOW_ENV}=allow`,
  ];
  if (policy.kind === 'gitlab') {
    lines.push(
      'commits by other contributors cannot be converted by you — rebase them out or sync the mirror first'
    );
  }
  return lines.join('\n');
}

function offenderNote(policy: HostPolicy): string {
  return policy.scope === 'self'
    ? "author or committer matches this clone's git identity and is not the host noreply identity"
    : 'committer email is not one of your verified emails on this host';
}

/** github's noreply identity is public by construction — printable;
 *  a gitlab verified email is private context, so the remedy resolves
 *  it through a subshell instead of echoing it. */
function stampEmail(policy: HostPolicy): string {
  return policy.kind === 'github' ? policy.identity.email : '"$(glab api user | jq -r .email)"';
}

/** The enter-time alignment: stamp the host identity worktree-local when
 *  the ambient identity violates the host's policy, and return the one
 *  console line saying what happened. Undefined = silent (unclassified
 *  remote, or the ambient identity already satisfies the policy). When
 *  the host probe cannot resolve a policy, or the stamp itself fails,
 *  the returned line is the exact stamp remedy — the failure surface
 *  moves before the first commit, and enter stays usable offline. */
export function alignWorktreeIdentity(
  cwd: string,
  remote: string,
  run: HostRun = hostRun(cwd, remote)
): string | undefined {
  const remoteState = resolveRemote(run, remote);
  if (remoteState === undefined) {
    return undefined;
  }
  const { kind, host, policy } = remoteState;
  if (policy === undefined) {
    return remedyLine(kind, cwd, host);
  }
  const violating = readLocalEmails(run).some(email => !isSafeEmail(policy, email));
  if (!violating) {
    return undefined;
  }
  return stampLocalIdentity(policy, run) ? stampedLine(policy, kind) : remedyLine(kind, cwd, host);
}

/** The one shared-config write is the worktree config extension itself —
 *  inert and identity-free; the identity lands in the per-worktree
 *  `config.worktree` only, never the shared repo config. */
function stampLocalIdentity(policy: HostPolicy, run: HostRun): boolean {
  if (run('git', ['config', 'extensions.worktreeConfig', 'true']).code !== 0) {
    return false;
  }
  return (
    run('git', ['config', '--worktree', 'user.email', policy.identity.email]).code === 0 &&
    run('git', ['config', '--worktree', 'user.name', policy.identity.name]).code === 0
  );
}

function stampedLine(policy: HostPolicy, kind: HostKind): string {
  const what =
    policy.kind === 'github' ? policy.identity.email : 'the verified primary email from glab auth';
  return (
    `stamped worktree-local identity for ${policy.host}: ${policy.identity.name} <${what}> — ` +
    `origin is a ${kind} remote and the ambient identity does not satisfy its policy`
  );
}

function remedyLine(kind: HostKind, cwd: string, host: string): string {
  return (
    `warning: origin is a ${kind} remote (${host}) but the host identity could not be resolved — ` +
    `stamp before the first commit:\n  ${stampCommand(kind, cwd, host)}`
  );
}

function stampCommand(kind: HostKind, cwd: string, host: string): string {
  const at = `git -C ${cwd} config user.email`;
  return kind === 'github'
    ? `${at} "$(gh api user --jq '.id|tostring + "+" + .login + "@users.noreply.${host}'")"`
    : `${at} "$(glab api user | jq -r .email)"`;
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? '';
}
