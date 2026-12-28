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
import { gitTry, shQuote } from '@broject/core';
import { remoteHost } from './commands/watch-clock.ts';

export type HostKind = 'github' | 'gitlab';

export interface ProcResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** The host-CLI probe target — one typed shape, never a bare hostname
 *  positional. */
export interface HostProbeTarget {
  readonly host: string;
}

/** One tolerant runner for every probe the seam makes — tests script it;
 *  production binds each tool to its codebase-owned spawn seam. The
 *  optional target is the exact destination being judged, so a
 *  multi-pushurl remote never borrows the first URL's account or instance. */
export type HostRun = (
  tool: 'git' | 'gh' | 'glab',
  args: string[],
  target?: HostProbeTarget
) => ProcResult;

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
  const normalized = host.toLowerCase();
  if (normalized.includes('github')) {
    return 'github';
  }
  if (normalized.includes('gitlab')) {
    return 'gitlab';
  }
  return undefined;
}

/** Ceiling for one host-CLI probe on the enter/push paths — a wedged
 *  child is killed, never a silent hang; the probe degrades to
 *  no-policy and every seam skips (fail-open). */
export const HOST_PROBE_TIMEOUT_MS = 10_000;

function cliProbe(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv | undefined
): ProcResult {
  const proc = /* NOSONAR */ spawnSync(cmd, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
    timeout: HOST_PROBE_TIMEOUT_MS,
    env,
  });
  return { code: proc.status ?? 1, out: proc.stdout || '', err: (proc.stderr || '').trim() };
}

/** The pinned gh argv — the API host must match the remote being judged,
 *  not gh's ambient default host (an unauthenticated or differently
 *  hosted default would resolve the WRONG account's noreply). The flag
 *  trails the api subcommand and its endpoint, the form gh accepts. */
export function ghProbeArgs(host: string | undefined, args: string[]): string[] {
  return host !== undefined && hostKind(host) === 'github' ? [...args, '--hostname', host] : args;
}

/** Production runner — git probes run inside the worktree; the host CLI
 *  probes are bounded and pinned to the destination being judged: gh's
 *  --hostname is already in the policy probe argv, glab pins GITLAB_HOST,
 *  so self-hosted instances are hit deterministically. */
export function hostRun(cwd: string): HostRun {
  return (tool, args, target) => {
    if (tool === 'git') {
      return gitTry(['-C', cwd, ...args]);
    }
    if (tool === 'gh') {
      return cliProbe('gh', args, cwd, undefined);
    }
    return cliProbe(
      'glab',
      args,
      cwd,
      target === undefined ? undefined : { ...process.env, GITLAB_HOST: target.host }
    );
  };
}

/** The classified remote — one typed shape instead of (kind, host)
 *  primitive pairs threaded through every helper. */
interface ClassifiedRemote {
  readonly kind: HostKind;
  readonly host: string;
}

/** The host's identity policy, or undefined when the host CLI probe
 *  cannot resolve one — undefined always means the caller skips. */
export function resolveHostPolicy(
  classified: ClassifiedRemote,
  run: HostRun
): HostPolicy | undefined {
  return classified.kind === 'github'
    ? githubPolicy(classified, run)
    : gitlabPolicy(classified, run);
}

/** The host CLI probe's user shape — parsed once, validated once, so the
 *  policy builders never branch on raw unknown fields. */
interface ProbeUser {
  readonly id?: unknown;
  readonly login?: unknown;
  readonly username?: unknown;
  readonly email?: unknown;
}

const isName = (value: unknown): value is string => typeof value === 'string' && value !== '';
const isEmail = (value: unknown): value is string =>
  typeof value === 'string' && value.includes('@');

function githubUser(
  run: HostRun,
  target: HostProbeTarget
): { id: number; login: string; email?: string } | undefined {
  const user = probeJson(run('gh', ghProbeArgs(target.host, ['api', 'user']), target).out);
  if (user === undefined) {
    return undefined;
  }
  if (typeof user.id !== 'number' || !isName(user.login)) {
    return undefined;
  }
  return { id: user.id, login: user.login, email: isEmail(user.email) ? user.email : undefined };
}

function gitlabUser(
  run: HostRun,
  target: HostProbeTarget
): { id: number; username: string; email: string } | undefined {
  const user = probeJson(run('glab', ['api', 'user'], target).out);
  if (user === undefined) {
    return undefined;
  }
  if (typeof user.id !== 'number' || !isName(user.username)) {
    return undefined;
  }
  if (!isEmail(user.email)) {
    return undefined;
  }
  return { id: user.id, username: user.username, email: user.email };
}

function githubPolicy(classified: ClassifiedRemote, run: HostRun): HostPolicy | undefined {
  const user = githubUser(run, classified);
  if (user === undefined) {
    return undefined;
  }
  const noreply = `${user.id}+${user.login}@users.noreply.${classified.host}`;
  return {
    kind: 'github',
    host: classified.host,
    safe: user.email === undefined ? [noreply] : [noreply, user.email],
    identity: { name: user.login, email: noreply },
    scope: 'self',
  };
}

function gitlabPolicy(classified: ClassifiedRemote, run: HostRun): HostPolicy | undefined {
  const user = gitlabUser(run, classified);
  if (user === undefined) {
    return undefined;
  }
  return {
    kind: 'gitlab',
    host: classified.host,
    safe: [user.email, `${user.id}-${user.username}@users.noreply.${classified.host}`],
    identity: { name: user.username, email: user.email },
    scope: 'pack',
  };
}

function probeJson(out: string): ProbeUser | undefined {
  try {
    const parsed: unknown = JSON.parse(out);
    return typeof parsed === 'object' && parsed !== null ? (parsed as ProbeUser) : undefined;
  } catch {
    return undefined;
  }
}

/** Membership in the host's accepted set — the exact safe list, plus the
 *  host's own noreply form for github only (any account's github noreply
 *  identity is public; a gitlab noreply is verified for nobody but its
 *  owner, so the gitlab set stays exact — the pusher's own noreply form
 *  is already in the safe list verbatim). */
export function isSafeEmail(policy: HostPolicy, email: string): boolean {
  return (
    policy.safe.includes(email) ||
    (policy.kind === 'github' && email.endsWith(`${NOREPLY_MARK}${policy.host}`))
  );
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

/** The remote's classification — local git probes only, no host CLI;
 *  every push destination classifies (a remote can push to several
 *  URLs), so an EMPTY array means the remote does not classify and the
 *  caller skips. */
function classifyRemote(run: HostRun, remote: string): ClassifiedRemote[] {
  // the push destinations classify — a fetch URL pointed at one host and
  // a pushurl pointed at another must not stamp the wrong identity; git
  // pushes to EVERY configured pushurl, so every destination judges
  const urls = run('git', ['remote', 'get-url', '--push', '--all', remote])
    .out.split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
  const classified: ClassifiedRemote[] = [];
  for (const url of urls) {
    const kind = hostKindOf(url);
    if (kind === undefined) {
      continue;
    }
    classified.push({ kind, host: (remoteHost(url) ?? '').toLowerCase() });
  }
  return classified;
}

export function guardWorkBranchPush(
  cwd: string,
  remote: string,
  run: HostRun = hostRun(cwd)
): string | undefined {
  if (overrideAllowed()) {
    return undefined;
  }
  const classified = classifyRemote(run, remote);
  if (classified.length === 0) {
    return undefined;
  }
  for (const destination of classified) {
    const policy = resolveHostPolicy(destination, run);
    if (policy === undefined) {
      continue;
    }
    const own = policy.scope === 'self' ? readLocalEmails(run) : [];
    const refusal = pushRefusalReason(run, { policy, remote }, own);
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return undefined;
}

function overrideAllowed(): boolean {
  // destructured so the env read stays a literal key (object-injection
  // scanner) — keep the name in lockstep with IDENTITY_GUARD_ALLOW_ENV
  const { BRO_IDENTITY_GUARD: allowOverride } = process.env;
  return allowOverride === 'allow';
}

/** The judged push — the classified policy plus the destination it arms. */
interface PushTarget {
  readonly policy: HostPolicy;
  readonly remote: string;
}

/** The first reason this push must not run — range, pack, judgment. */
function pushRefusalReason(
  run: HostRun,
  target: PushTarget,
  own: readonly string[]
): string | undefined {
  const base = pushRangeRef(run, target.remote);
  if (base === undefined) {
    return undefined;
  }
  const commits = readPushedCommits(run, base);
  if (commits.length === 0) {
    return undefined;
  }
  const offenders = offPolicyCommits(target.policy, own, commits);
  return offenders.length === 0
    ? undefined
    : pushRefusal({ policy: target.policy, remote: target.remote, base }, offenders);
}

/** The refusal context — one shape instead of loose string parameters. */
interface PushRefusalCtx {
  readonly policy: HostPolicy;
  readonly remote: string;
  readonly base: string;
}

function pushRefusal(ctx: PushRefusalCtx, offenders: OffendingCommit[]): string {
  const { policy, remote, base } = ctx;
  const shas = offenders.map(offender => offender.sha.slice(0, 12)).join(', ');
  const lines = [
    `push refused by the identity guard: ${policy.host} would decline these commits`,
    `offending commit(s) [${shas}] — ${offenderNote(policy)}`,
    'remedy — run in the pushed worktree: stamp the host identity worktree-local, convert the range, push again:',
    `  git config extensions.worktreeConfig true && git config --worktree user.email ${stampEmail(policy)}`,
    `  git rebase --exec 'git commit --amend --reset-author --no-edit' ${shQuote(base)}`,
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
 *  remote, or the ambient identity already satisfies the policy). The
 *  host-CLI probe only fires when action is needed — a locally-aligned
 *  enter never touches the network. When the probe cannot resolve a
 *  policy, or the stamp itself fails, the returned line is the exact
 *  stamp remedy — the failure surface moves before the first commit,
 *  and enter stays usable offline. */
export function alignWorktreeIdentity(
  cwd: string,
  remote: string,
  run: HostRun = hostRun(cwd)
): string | undefined {
  // the stamp serves the first classified destination — the primary push
  // target; every destination is still judged at push time by the guard
  const classified = classifyRemote(run, remote).at(0);
  if (classified === undefined) {
    return undefined;
  }
  const ambient = readLocalEmails(run);
  if (plausiblyAligned(classified, ambient)) {
    return undefined;
  }
  const policy = resolveHostPolicy(classified, run);
  if (policy === undefined) {
    return remedyLine(classified, false);
  }
  if (ambientSatisfies(policy, ambient)) {
    return undefined;
  }
  const outcome = stampLocalIdentity(policy, run);
  return outcome.ok ? stampedLine(policy) : remedyLine(classified, outcome.bare);
}

/** The local-only pre-test — a remote whose ambient identity passes it
 *  never pays the host-CLI probe. Only github has a locally provable
 *  aligned form: every ambient identity being the host noreply identity
 *  IS the host's safe form. A gitlab address that merely looks like a
 *  real email proves nothing about verification, so gitlab always
 *  resolves its policy (bounded, fail-open probe). An empty ambient set
 *  is never aligned — stamping gives a fresh worktree a working
 *  identity. */
function plausiblyAligned(classified: ClassifiedRemote, ambient: readonly string[]): boolean {
  if (classified.kind !== 'github' || ambient.length === 0) {
    return false;
  }
  return ambient.every(email => email.endsWith(`${NOREPLY_MARK}${classified.host}`));
}

/** The full-policy check after the probe — catches identities only the
 *  host knows about (an ambient identity equal to the account's public
 *  email satisfies github without any stamp). An empty ambient set
 *  always violates: the worktree has no identity to keep. */
function ambientSatisfies(policy: HostPolicy, ambient: readonly string[]): boolean {
  return ambient.length > 0 && ambient.every(email => isSafeEmail(policy, email));
}

/** The stamp's outcome — a bare common repository is a distinct refusal
 *  because its remedy must NOT enable the extension the check avoided. */
type StampOutcome = { readonly ok: true } | { readonly ok: false; readonly bare: boolean };

/** A bare common repository must not gain the worktree config extension —
 *  linked worktrees would read its core.bare and break. The probe reads
 *  the shared config file directly, untouched by the worktree layer. */
function stampableWorktree(run: HostRun): boolean {
  const common = firstLine(
    run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']).out
  );
  if (common === '') {
    return true;
  }
  const bare = run('git', ['config', '--file', `${common}/config`, '--get', 'core.bare']);
  return bare.code !== 0 || bare.out.trim() !== 'true';
}

/** The one shared-config write is the worktree config extension itself —
 *  inert and identity-free; the identity lands in the per-worktree
 *  `config.worktree` only, never the shared repo config. A failed name
 *  write rolls the email write back — a half-stamped identity is worse
 *  than none. */
function stampLocalIdentity(policy: HostPolicy, run: HostRun): StampOutcome {
  if (!stampableWorktree(run)) {
    return { ok: false, bare: true };
  }
  if (run('git', ['config', 'extensions.worktreeConfig', 'true']).code !== 0) {
    return { ok: false, bare: false };
  }
  if (run('git', ['config', '--worktree', 'user.email', policy.identity.email]).code !== 0) {
    return { ok: false, bare: false };
  }
  if (run('git', ['config', '--worktree', 'user.name', policy.identity.name]).code !== 0) {
    run('git', ['config', '--worktree', '--unset', 'user.email']);
    return { ok: false, bare: false };
  }
  return { ok: true };
}

function stampedLine(policy: HostPolicy): string {
  const what =
    policy.kind === 'github' ? policy.identity.email : 'the verified primary email from glab auth';
  return (
    `stamped worktree-local identity for ${policy.host}: ${policy.identity.name} <${what}> — ` +
    `origin is a ${policy.kind} remote and the ambient identity does not satisfy its policy`
  );
}

function remedyLine(classified: ClassifiedRemote, bare: boolean): string {
  if (bare) {
    // the extension step is deliberately absent — enabling it on a bare
    // common repository is exactly what the stamp refused to do
    return (
      `warning: origin is a ${classified.kind} remote (${classified.host}) and the shared ` +
      'repository is bare — the worktree config extension is deliberately not enabled; ' +
      'stamp the identity manually before the first commit (a plain git config user.email ' +
      'writes the shared repo config — decide the scope yourself)'
    );
  }
  return (
    `warning: origin is a ${classified.kind} remote (${classified.host}) but the host identity ` +
    `could not be resolved — stamp before the first commit (run inside the worktree):\n  ` +
    stampCommand(classified)
  );
}

function stampCommand(classified: ClassifiedRemote): string {
  // worktree-scoped exactly like the automatic stamp, pinned to the
  // remote's own host, and with no -C path interpolation: the enter
  // output already prints `cd <path>`
  const at = 'git config extensions.worktreeConfig true && git config --worktree user.email';
  return classified.kind === 'github'
    ? `${at} "$(gh api user --hostname ${classified.host} --jq '${jqNoreply(classified.host)}')"`
    : `${at} "$(glab api user | jq -r .email)"`;
}

/** The jq builds the noreply identity — `.id|tostring` is parenthesized
 *  so the pipe does not feed the whole concatenation, and the program is
 *  single-quoted in shell with its double quotes intact. */
function jqNoreply(host: string): string {
  return `(.id|tostring) + "+" + .login + "@users.noreply.${host}"`;
}

function firstLine(text: string): string {
  return text.split('\n')[0]?.trim() ?? '';
}
