import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignWorktreeIdentity,
  ghProbeArgs,
  guardWorkBranchPush,
  hostKindOf,
  IDENTITY_GUARD_ALLOW_ENV,
  isSafeEmail,
  offPolicyCommits,
  readLocalEmails,
  readPushedCommits,
  resolveHostPolicy,
  type HostRun,
  type ProcResult,
} from './git-host-identity.ts';

type Responses = Record<string, string | ProcResult>;

/** A scripted runner: full `tool args...` keys win, then raw-string
 *  responses succeed with that stdout; anything unscripted fails — so a
 *  test only scripts the probes whose answers matter. */
const fakeRun = (responses: Responses): { run: HostRun; calls: string[] } => {
  const calls: string[] = [];
  const run: HostRun = (tool, args) => {
    const key = `${tool} ${args.join(' ')}`;
    calls.push(key);
    const res = responses[key];
    if (res === undefined) {
      return { code: 1, out: '', err: 'unscripted' };
    }
    if (typeof res === 'string') {
      return { code: 0, out: res, err: '' };
    }
    return res;
  };
  return { run, calls };
};

const GITHUB_URL = 'https://github.com/octo/repo.git';
const GH_USER = '{"id":1234,"login":"octo","email":null}';
const GH_USER_PUBLIC = '{"id":1234,"login":"octo","email":"octo@public.example"}';
const GLAB_USER = '{"id":7,"username":"u1","email":"u1@corp.example"}';
const CORP = 'corp@biz.example';
const RANGE_COMMIT = `abc1234567890abcdef\t${CORP}\t${CORP}`;
const SAFE_COMMIT = `def4567890abcdef\t1234+octo@users.noreply.github.com\t1234+octo@users.noreply.github.com`;
const REMOTE_OF: Responses = { 'git remote get-url --push --all origin': GITHUB_URL };

describe('hostKindOf', () => {
  const cases: [string, 'github' | 'gitlab' | undefined][] = [
    ['https://github.com/octo/repo.git', 'github'],
    ['https://token@github.com/octo/repo.git', 'github'],
    ['git@github.com:octo/repo.git', 'github'],
    ['ssh://git@gitlab.com/octo/repo.git', 'gitlab'],
    ['https://gitlab.corp.example/octo/repo.git', 'gitlab'],
    ['https://bitbucket.org/octo/repo.git', undefined],
    ['/local/path/only', undefined],
    ['', undefined],
  ];
  for (const [url, want] of cases) {
    test(`classifies ${url || '(empty)'}`, () => {
      assert.equal(hostKindOf(url), want);
    });
  }

  test('hostname matching is case-insensitive', () => {
    assert.equal(hostKindOf('git@GITHUB.COM:owner/repo.git'), 'github');
    assert.equal(hostKindOf('https://GitLab.Corp.Example/owner/repo.git'), 'gitlab');
  });
});

describe('ghProbeArgs', () => {
  test('pins the github host after the endpoint, leaves foreign hosts and bare calls unpinned', () => {
    assert.deepEqual(ghProbeArgs('github.com', ['api', 'user']), [
      'api',
      'user',
      '--hostname',
      'github.com',
    ]);
    assert.deepEqual(ghProbeArgs('github.corp.example', ['api', 'user']), [
      'api',
      'user',
      '--hostname',
      'github.corp.example',
    ]);
    assert.deepEqual(ghProbeArgs('gitlab.com', ['api', 'user']), ['api', 'user']);
    assert.deepEqual(ghProbeArgs(undefined, ['api', 'user']), ['api', 'user']);
  });
});

describe('resolveHostPolicy', () => {
  test('github stamps the noreply identity and trusts only it when private', () => {
    const { run } = fakeRun({ 'gh api user --hostname github.com': GH_USER });
    const policy = resolveHostPolicy({ kind: 'github', host: 'github.com' }, run);
    assert.deepEqual(policy, {
      kind: 'github',
      host: 'github.com',
      safe: ['1234+octo@users.noreply.github.com'],
      identity: { name: 'octo', email: '1234+octo@users.noreply.github.com' },
      scope: 'self',
    });
  });

  test('github adds the account public email to the safe set', () => {
    const { run } = fakeRun({ 'gh api user --hostname github.com': GH_USER_PUBLIC });
    const policy = resolveHostPolicy({ kind: 'github', host: 'github.com' }, run);
    assert.deepEqual(policy?.safe, ['1234+octo@users.noreply.github.com', 'octo@public.example']);
  });

  test('github probe failure is no policy', () => {
    const { run } = fakeRun({});
    assert.equal(resolveHostPolicy({ kind: 'github', host: 'github.com' }, run), undefined);
  });

  test('github junk json or a bare login is no policy', () => {
    assert.equal(
      resolveHostPolicy(
        { kind: 'github', host: 'github.com' },
        fakeRun({ 'gh api user --hostname github.com': 'not json' }).run
      ),
      undefined
    );
    assert.equal(
      resolveHostPolicy(
        { kind: 'github', host: 'github.com' },
        fakeRun({ 'gh api user --hostname github.com': '{"login":"octo"}' }).run
      ),
      undefined
    );
  });

  test('gitlab stamps the verified primary email', () => {
    const { run } = fakeRun({ 'glab api user': GLAB_USER });
    const policy = resolveHostPolicy({ kind: 'gitlab', host: 'gitlab.com' }, run);
    assert.deepEqual(policy, {
      kind: 'gitlab',
      host: 'gitlab.com',
      safe: ['u1@corp.example', '7-u1@users.noreply.gitlab.com'],
      identity: { name: 'u1', email: 'u1@corp.example' },
      scope: 'pack',
    });
  });

  test('gitlab without a resolvable verified email is no policy', () => {
    const { run } = fakeRun({ 'glab api user': '{"id":7,"username":"u1","email":null}' });
    assert.equal(resolveHostPolicy({ kind: 'gitlab', host: 'gitlab.com' }, run), undefined);
  });

  test('host probes carry the exact destination being judged', () => {
    const seen: string[] = [];
    const run: HostRun = (tool, args, target) => {
      seen.push(`${tool}:${target?.host ?? ''}:${args.join(' ')}`);
      const out = tool === 'gh' ? GH_USER : GLAB_USER;
      return { code: 0, out, err: '' };
    };
    assert.ok(resolveHostPolicy({ kind: 'github', host: 'github.corp.example' }, run));
    assert.ok(resolveHostPolicy({ kind: 'gitlab', host: 'gitlab.corp.example' }, run));
    assert.deepEqual(seen, [
      'gh:github.corp.example:api user --hostname github.corp.example',
      'glab:gitlab.corp.example:api user',
    ]);
  });
});

describe('isSafeEmail', () => {
  test('the host noreply suffix is safe, a foreign host noreply is not', () => {
    const policy = resolveHostPolicy(
      { kind: 'github', host: 'github.com' },
      fakeRun({ 'gh api user --hostname github.com': GH_USER }).run
    );
    assert.ok(policy !== undefined);
    assert.equal(isSafeEmail(policy, '1234+octo@users.noreply.github.com'), true);
    assert.equal(isSafeEmail(policy, 'legacy@users.noreply.github.com'), true);
    assert.equal(isSafeEmail(policy, 'x@users.noreply.gitlab.com'), false);
  });

  test('a gitlab safe set is exact — another account noreply is unverified for the pusher', () => {
    const policy = resolveHostPolicy(
      { kind: 'gitlab', host: 'gitlab.com' },
      fakeRun({ 'glab api user': GLAB_USER }).run
    );
    assert.ok(policy !== undefined);
    assert.equal(isSafeEmail(policy, 'u1@corp.example'), true);
    assert.equal(isSafeEmail(policy, '7-u1@users.noreply.gitlab.com'), true);
    assert.equal(isSafeEmail(policy, '999-other@users.noreply.gitlab.com'), false);
  });
});

describe('readLocalEmails', () => {
  test('reads every configured identity, none when unset', () => {
    const { run } = fakeRun({ 'git config --get-all user.email': `${CORP}\nsecond@x.example\n` });
    assert.deepEqual(readLocalEmails(run), [CORP, 'second@x.example']);
    assert.deepEqual(readLocalEmails(fakeRun({}).run), []);
  });
});

describe('readPushedCommits', () => {
  test('parses the range rows and drops malformed ones', () => {
    const { run } = fakeRun({
      'git log --format=%H%x09%ae%x09%ce refs/remotes/origin/main..HEAD': `${RANGE_COMMIT}\n${SAFE_COMMIT}\n\nshortline`,
    });
    const commits = readPushedCommits(run, 'refs/remotes/origin/main');
    assert.deepEqual(commits, [
      { sha: 'abc1234567890abcdef', author: CORP, committer: CORP },
      {
        sha: 'def4567890abcdef',
        author: '1234+octo@users.noreply.github.com',
        committer: '1234+octo@users.noreply.github.com',
      },
    ]);
  });

  test('a failing log is nothing to judge', () => {
    assert.deepEqual(readPushedCommits(fakeRun({}).run, 'refs/remotes/origin/main'), []);
  });
});

describe('offPolicyCommits', () => {
  const githubPolicy = () =>
    resolveHostPolicy(
      { kind: 'github', host: 'github.com' },
      fakeRun({ 'gh api user --hostname github.com': GH_USER }).run
    );
  const gitlabPolicy = () =>
    resolveHostPolicy(
      { kind: 'gitlab', host: 'gitlab.com' },
      fakeRun({ 'glab api user': GLAB_USER }).run
    );
  const commits = [
    { sha: 'aaa', author: CORP, committer: CORP },
    { sha: 'bbb', author: 'other@x.example', committer: 'other@x.example' },
    {
      sha: 'ccc',
      author: '1234+octo@users.noreply.github.com',
      committer: '1234+octo@users.noreply.github.com',
    },
  ];

  test('github judges only this clone identities on both sides', () => {
    const policy = githubPolicy();
    assert.ok(policy !== undefined);
    assert.deepEqual(offPolicyCommits(policy, [CORP], commits), [
      { sha: 'aaa', sides: 'author+committer' },
    ]);
  });

  test('github skips everything once the identity is the noreply one', () => {
    const policy = githubPolicy();
    assert.ok(policy !== undefined);
    assert.deepEqual(offPolicyCommits(policy, ['1234+octo@users.noreply.github.com'], commits), []);
  });

  test('gitlab judges every committer in the pack', () => {
    const policy = gitlabPolicy();
    assert.ok(policy !== undefined);
    assert.deepEqual(offPolicyCommits(policy, [], commits), [
      { sha: 'aaa', sides: 'committer' },
      { sha: 'bbb', sides: 'committer' },
      { sha: 'ccc', sides: 'committer' },
    ]);
  });
});

describe('guardWorkBranchPush', () => {
  const logKey = 'git log --format=%H%x09%ae%x09%ce refs/remotes/origin/main..HEAD';

  const githubPushSetup = (log: string): Responses => ({
    ...REMOTE_OF,
    'git branch --show-current': 'work/x\n',
    'git symbolic-ref refs/remotes/origin/HEAD': 'refs/remotes/origin/main',
    'git rev-parse --verify --quiet refs/remotes/origin/main': 'deadbeef\n',
    [logKey]: log,
    'git config --get-all user.email': `${CORP}\n`,
    'gh api user --hostname github.com': GH_USER,
  });

  test('fails fast on a github-host pack carrying a private identity', () => {
    const { run } = fakeRun(githubPushSetup(`${RANGE_COMMIT}\n${SAFE_COMMIT}\n`));
    const refusal = guardWorkBranchPush('/wt', 'origin', run);
    assert.match(refusal ?? '', /push refused by the identity guard: github\.com/);
    assert.match(refusal ?? '', /abc123456789/);
    assert.match(refusal ?? '', /1234\+octo@users\.noreply\.github\.com/);
    assert.match(
      refusal ?? '',
      /git rebase --exec 'git commit --amend --reset-author --no-edit' refs\/remotes\/origin\/main/
    );
    assert.match(refusal ?? '', /git push --set-upstream origin HEAD/);
    assert.match(refusal ?? '', new RegExp(IDENTITY_GUARD_ALLOW_ENV));
    // the offending email must never reach the guidance
    assert.ok(!refusal?.includes(CORP));
  });

  test('a hostile base ref is shell-quoted in the remedy', () => {
    const { run } = fakeRun({
      ...REMOTE_OF,
      'git branch --show-current': 'work/a;boom\n',
      'git rev-parse --verify --quiet refs/remotes/origin/work/a;boom': 'deadbeef\n',
      'git log --format=%H%x09%ae%x09%ce refs/remotes/origin/work/a;boom..HEAD': RANGE_COMMIT,
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
    });
    const refusal = guardWorkBranchPush('/wt', 'origin', run);
    assert.match(refusal ?? '', /'refs\/remotes\/origin\/work\/a;boom'/);
  });

  test('a clean noreply pack pushes', () => {
    const { run } = fakeRun(githubPushSetup(`${SAFE_COMMIT}\n`));
    assert.equal(guardWorkBranchPush('/wt', 'origin', run), undefined);
  });

  test('another contributor commits never trip the github guard', () => {
    const other = `aaa111\tother@x.example\tother@x.example`;
    const { run } = fakeRun(githubPushSetup(other));
    assert.equal(guardWorkBranchPush('/wt', 'origin', run), undefined);
  });

  test('gitlab refuses unverified committers and never echoes emails', () => {
    const noreplyCommit = `aaa222\t1234+octo@users.noreply.github.com\t1234+octo@users.noreply.github.com`;
    const { run } = fakeRun({
      'git remote get-url --push --all origin': 'https://gitlab.com/mirror/repo.git',
      'git branch --show-current': 'work/x\n',
      'git symbolic-ref refs/remotes/origin/HEAD': 'refs/remotes/origin/main',
      'git rev-parse --verify --quiet refs/remotes/origin/main': 'deadbeef\n',
      [logKey]: noreplyCommit,
      'glab api user': GLAB_USER,
    });
    const refusal = guardWorkBranchPush('/wt', 'origin', run);
    assert.match(refusal ?? '', /gitlab\.com would decline/);
    assert.match(refusal ?? '', /glab api user \| jq -r \.email/);
    assert.match(refusal ?? '', /other contributors/);
    assert.ok(!refusal?.includes('1234+octo@users.noreply.github.com'));
  });

  test('an unclassified remote never spawns a host probe', () => {
    const { run, calls } = fakeRun({
      'git remote get-url --push --all origin': 'https://bitbucket.org/octo/repo.git',
    });
    assert.equal(guardWorkBranchPush('/wt', 'origin', run), undefined);
    assert.ok(calls.every(key => !key.startsWith('gh ') && !key.startsWith('glab ')));
  });

  test('an unresolvable policy or range skips the guard', () => {
    assert.equal(guardWorkBranchPush('/wt', 'origin', fakeRun(REMOTE_OF).run), undefined);
    const noRange = fakeRun({
      ...REMOTE_OF,
      'gh api user --hostname github.com': GH_USER,
      'git branch --show-current': 'work/x\n',
    });
    assert.equal(guardWorkBranchPush('/wt', 'origin', noRange.run), undefined);
  });

  test('the override env disables the guard entirely', () => {
    process.env[IDENTITY_GUARD_ALLOW_ENV] = 'allow';
    try {
      const { run, calls } = fakeRun(githubPushSetup(`${RANGE_COMMIT}\n`));
      assert.equal(guardWorkBranchPush('/wt', 'origin', run), undefined);
      assert.deepEqual(calls, []);
    } finally {
      delete process.env[IDENTITY_GUARD_ALLOW_ENV];
    }
  });
});

describe('alignWorktreeIdentity', () => {
  const stampCalls = (calls: string[]): string[] =>
    calls.filter(key => key.includes('--worktree') || key.includes('extensions.worktreeConfig'));

  /** The aligned-outcome assertion — silent result, no stamp writes, and
   *  no host-CLI probe anywhere in the probe log. */
  const assertSilentNoProbe = (outcome: { result: string | undefined; calls: string[] }): void => {
    assert.equal(outcome.result, undefined);
    assert.deepEqual(stampCalls(outcome.calls), []);
    assert.ok(outcome.calls.every(key => !key.startsWith('gh ') && !key.startsWith('glab ')));
  };

  test('stamps the noreply identity worktree-local for a github origin', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
      'git config extensions.worktreeConfig true': '',
      'git config --worktree user.email 1234+octo@users.noreply.github.com': '',
      'git config --worktree user.name octo': '',
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /stamped worktree-local identity for github\.com/);
    assert.match(line ?? '', /1234\+octo@users\.noreply\.github\.com/);
    assert.ok(calls.includes('git config extensions.worktreeConfig true'));
    assert.ok(
      calls.includes('git config --worktree user.email 1234+octo@users.noreply.github.com')
    );
    assert.ok(calls.includes('git config --worktree user.name octo'));
  });

  test('an aligned ambient identity stays silent, writes nothing, never probes', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': '1234+octo@users.noreply.github.com\n',
      'gh api user --hostname github.com': GH_USER,
    });
    assertSilentNoProbe({ result: alignWorktreeIdentity('/wt', 'origin', run), calls });
  });

  test('an empty ambient identity stamps — a fresh worktree gets a working identity', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': { code: 1, out: '', err: 'unset' },
      'gh api user --hostname github.com': GH_USER,
      'git config extensions.worktreeConfig true': '',
      'git config --worktree user.email 1234+octo@users.noreply.github.com': '',
      'git config --worktree user.name octo': '',
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /stamped worktree-local identity for github\.com/);
    assert.ok(calls.includes('git config --worktree user.name octo'));
  });

  test('an ambient identity equal to the account public email needs no stamp', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': 'octo@public.example\n',
      'gh api user --hostname github.com': GH_USER_PUBLIC,
    });
    assert.equal(alignWorktreeIdentity('/wt', 'origin', run), undefined);
    assert.deepEqual(stampCalls(calls), []);
  });

  test('a failed name write rolls the email stamp back', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
      'git config extensions.worktreeConfig true': '',
      'git config --worktree user.email 1234+octo@users.noreply.github.com': '',
      'git config --worktree user.name octo': { code: 1, out: '', err: 'denied' },
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /warning: origin is a github remote/);
    assert.ok(calls.includes('git config --worktree --unset user.email'));
  });

  test('an unresolvable host identity degrades to the printed remedy', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': `${CORP}\n`,
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /warning: origin is a github remote/);
    assert.match(line ?? '', /gh api user --hostname github\.com --jq/);
    assert.deepEqual(stampCalls(calls), []);
  });

  test('a failed stamp degrades to the same remedy warning', () => {
    const { run } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
      'git config extensions.worktreeConfig true': { code: 1, out: '', err: 'read-only' },
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /warning: origin is a github remote/);
  });

  test('a gitlab origin stamps without echoing the verified email', () => {
    const { run, calls } = fakeRun({
      'git remote get-url --push --all origin': 'https://gitlab.com/mirror/repo.git',
      'git config --get-all user.email': '1234+octo@users.noreply.github.com\n',
      'glab api user': GLAB_USER,
      'git config extensions.worktreeConfig true': '',
      'git config --worktree user.email u1@corp.example': '',
      'git config --worktree user.name u1': '',
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /stamped worktree-local identity for gitlab\.com/);
    assert.match(line ?? '', /verified primary email from glab auth/);
    assert.ok(calls.includes('git config --worktree user.email u1@corp.example'));
    assert.ok(!line?.includes('u1@corp.example'));
  });

  test('a corporate identity satisfies a gitlab origin after the policy resolves', () => {
    const { run, calls } = fakeRun({
      'git remote get-url --push --all origin': 'https://gitlab.com/mirror/repo.git',
      'git config --get-all user.email': `${CORP}\n`,
      'glab api user': '{"id":7,"username":"u1","email":"corp@biz.example"}',
    });
    // a non-noreply gitlab address proves nothing locally, so the policy
    // DOES resolve here — and the verified primary needs no stamp
    const result = alignWorktreeIdentity('/wt', 'origin', run);
    assert.equal(result, undefined);
    assert.deepEqual(stampCalls(calls), []);
    assert.ok(calls.some(key => key.startsWith('glab ')));
  });

  test('a bare common repository skips the stamp and prints the bare-safe remedy', () => {
    const { run, calls } = fakeRun({
      ...REMOTE_OF,
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
      'git rev-parse --path-format=absolute --git-common-dir': '/srv/repo.git\n',
      'git config --file /srv/repo.git/config --get core.bare': 'true\n',
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /bare/);
    assert.match(line ?? '', /deliberately not enabled/);
    assert.ok(!line?.includes('extensions.worktreeConfig'));
    assert.deepEqual(stampCalls(calls), []);
  });

  test('a multi-pushurl remote judges every destination', () => {
    const { run } = fakeRun({
      'git remote get-url --push --all origin':
        'https://gitlab.com/mirror/repo.git\nhttps://github.com/octo/repo.git\n',
      'git branch --show-current': 'work/x\n',
      'git symbolic-ref refs/remotes/origin/HEAD': 'refs/remotes/origin/main',
      'git rev-parse --verify --quiet refs/remotes/origin/main': 'deadbeef\n',
      'git log --format=%H%x09%ae%x09%ce refs/remotes/origin/main..HEAD': `aaa222\t1234+octo@users.noreply.github.com\t1234+octo@users.noreply.github.com`,
      'glab api user': GLAB_USER,
      'gh api user --hostname github.com': GH_USER,
    });
    // the gitlab destination refuses the noreply committer even though
    // the github destination would accept it
    const refusal = guardWorkBranchPush('/wt', 'origin', run);
    assert.match(refusal ?? '', /gitlab\.com would decline/);
  });

  test('the stamped host is normalized to lowercase', () => {
    const { run } = fakeRun({
      'git remote get-url --push --all origin': 'https://GITHUB.COM/octo/repo.git\n',
      'git config --get-all user.email': `${CORP}\n`,
      'gh api user --hostname github.com': GH_USER,
      'git config extensions.worktreeConfig true': '',
      'git config --worktree user.email 1234+octo@users.noreply.github.com': '',
      'git config --worktree user.name octo': '',
    });
    const line = alignWorktreeIdentity('/wt', 'origin', run);
    assert.match(line ?? '', /for github\.com/);
    assert.doesNotMatch(line ?? '', /GITHUB\.COM/);
  });

  test('an unclassified remote stays silent', () => {
    const { run, calls } = fakeRun({
      'git remote get-url --push --all origin': 'https://bitbucket.org/octo/repo.git',
      'git config --get-all user.email': `${CORP}\n`,
    });
    assertSilentNoProbe({ result: alignWorktreeIdentity('/wt', 'origin', run), calls });
  });
});
