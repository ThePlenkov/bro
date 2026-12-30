import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { createEmptyLock, writeBroLockAtomic } from './bro-lock.ts';
import { ioReadRegularFileBytes, ioRealpath } from './io.ts';
import { verifyRuntimeLock } from './runtime-integrity.ts';
import { hashSetupConfigFile } from './setup-config-eval.ts';
import { hashSetupConfigLayers, loadSetupConfig } from './setup-config-load.ts';
import {
  approveProjectConfigTrust,
  readTrustedConfigsStore,
  resolveProjectConfigTrust,
  revokeProjectConfigTrust,
  trustedConfigsStorePath,
} from './setup-config-trust.ts';
import { SetupResolutionError } from './setup-error.ts';
import { tmpDir } from './testtmp.ts';

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function initRepo(): string {
  const repo = tmpDir('bro64-tofu-repo-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return repo;
}

function fixture(): { repo: string; home: string; storePath: string } {
  const repo = initRepo();
  const home = tmpDir('bro64-tofu-home-');
  write(repo, 'dep.ts', 'export const value = "@ns/one"\n');
  write(
    repo,
    'bro.config.ts',
    'import { value } from "./dep"\nexport default { aliases: { one: value } }\n'
  );
  return { repo, home, storePath: trustedConfigsStorePath(home) };
}

function options(repo: string, home: string) {
  return { repoRoot: repo, cwd: repo, homeDir: home };
}

async function errorCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof SetupResolutionError) return err.diagnostics[0].code;
    throw err;
  }
  return '';
}

describe('BRO-64 TOFU trust lifecycle', () => {
  test('first-use interactive approval records the exact transitive content hash once', async () => {
    const { repo, home, storePath } = fixture();
    const questions: string[] = [];
    const first = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: question => {
        questions.push(question);
        return 'y';
      },
      now: () => new Date('2027-01-02T03:04:05.000Z'),
    });
    const expected = hashSetupConfigFile(join(repo, 'bro.config.ts'), {
      root: repo,
      restricted: true,
    }).hash;
    assert.equal(first.status, 'approved');
    assert.equal(first.trusted, true);
    assert.equal(questions.length, 1);
    assert.match(
      questions[0] ?? '',
      /^Trust .+\/bro\.config\.ts \(sha256: [0-9a-f]{8}\)\? \[y\/N\]$/
    );
    const stored = readTrustedConfigsStore({ homeDir: home });
    assert.equal(Object.keys(stored.entries).length, 1);
    assert.equal(Object.keys(stored.entries)[0], ioRealpath(repo));
    const canonicalEntry = Object.values(stored.entries)[0];
    assert.deepEqual(canonicalEntry, {
      sha256: expected,
      approvedAt: '2027-01-02T03:04:05.000Z',
    });
    assert.equal(ioReadRegularFileBytes(storePath).mode & 0o777, 0o600);

    const second = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: () => {
        throw new Error('trusted content must not re-prompt');
      },
    });
    assert.equal(second.status, 'trusted');
    assert.equal(second.trusted, true);
  });

  test('a transitive dependency edit invalidates approval and a non-y answer changes nothing', async () => {
    const { repo, home } = fixture();
    const before = approveProjectConfigTrust({
      ...options(repo, home),
      now: () => new Date('2027-01-02T03:04:05.000Z'),
    });
    write(repo, 'dep.ts', 'export const value = "@ns/two"\n');
    let prompts = 0;
    const refused = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: () => {
        prompts += 1;
        return 'N';
      },
    });
    assert.equal(prompts, 1);
    assert.equal(refused.status, 'refused');
    assert.equal(refused.trusted, false);
    assert.equal(refused.warning, undefined);
    const stored = readTrustedConfigsStore({ homeDir: home });
    assert.equal(Object.values(stored.entries)[0]?.sha256, before.sha256);
    assert.notEqual(Object.values(stored.entries)[0]?.sha256, refused.sha256);
  });

  test('EOF is refusal and only exact lowercase y approves', async () => {
    const { repo, home } = fixture();
    const eof = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: () => null,
    });
    assert.equal(eof.status, 'refused');
    assert.deepEqual(readTrustedConfigsStore({ homeDir: home }).entries, {});
    for (const answer of ['Y', 'yes', ' y']) {
      const answerHome = tmpDir('bro64-tofu-answer-home-');
      const result = await resolveProjectConfigTrust({
        ...options(repo, answerHome),
        interactive: true,
        prompt: () => answer,
      });
      assert.equal(result.status, 'refused');
    }
  });

  test('content changed after the decision refuses before execution with config.trust_mismatch', async () => {
    const { repo, home } = fixture();
    write(
      repo,
      'bro.config.ts',
      'import "./dep"\nprocess.env.BRO64_TOCTOU_EXECUTED = "yes"\nexport default {}\n'
    );
    const trust = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: () => 'y',
    });
    write(repo, 'dep.ts', 'export const value = "@ns/changed"\n');
    assert.equal(trust.sha256 !== undefined, true);
    assert.equal(trust.layerHashes !== undefined, true);
    const code = await errorCode(async () =>
      loadSetupConfig({
        ...options(repo, home),
        projectTrusted: trust.trusted,
        projectTrust: {
          sha256: trust.sha256 ?? '',
          layerHashes: trust.layerHashes ?? {},
        },
      })
    );
    assert.equal(code, 'config.trust_mismatch');
    assert.equal(process.env.BRO64_TOCTOU_EXECUTED, undefined);
  });

  test('an incomplete proof is rejected instead of marking unevaluated config trusted', async () => {
    const { repo, home } = fixture();
    const trust = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: () => 'y',
    });
    const layerHashes = { ...(trust.layerHashes ?? {}) };
    delete layerHashes.project;
    const code = await errorCode(async () =>
      loadSetupConfig({
        ...options(repo, home),
        projectTrusted: trust.trusted,
        projectTrust: { sha256: trust.sha256 ?? '', layerHashes },
      })
    );
    assert.equal(code, 'config.trust_mismatch');
  });

  test('a demoted local config uses the same repository TOFU approval when no project file exists', async () => {
    const repo = initRepo();
    const home = tmpDir('bro64-tofu-demoted-home-');
    write(repo, '.bro/bro.local.config.ts', 'export default {}\n');
    const prompts: string[] = [];
    const result = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: true,
      prompt: question => {
        prompts.push(question);
        return 'y';
      },
    });
    const expected = hashSetupConfigFile(join(repo, '.bro', 'bro.local.config.ts'), {
      root: repo,
      restricted: true,
    }).hash;
    assert.equal(result.status, 'approved');
    assert.equal(result.sha256, expected);
    assert.equal(result.path, join(repo, '.bro', 'bro.local.config.ts'));
    assert.equal(prompts.length, 1);
    assert.equal(
      Object.values(readTrustedConfigsStore({ homeDir: home }).entries)[0]?.sha256,
      expected
    );
  });

  test('trust resolution does not stat the implicit global config layer', async () => {
    const { repo, home } = fixture();
    const configHome = join(home, '.config');
    mkdirSync(configHome, { recursive: true });
    chmodSync(configHome, 0);
    try {
      const result = await resolveProjectConfigTrust({
        ...options(repo, home),
        interactive: false,
      });
      assert.equal(result.status, 'untrusted');
    } finally {
      chmodSync(configHome, 0o700);
    }
  });

  test('trust resolution does not stat an ignored implicit local config layer', async () => {
    const repo = initRepo();
    const home = tmpDir('bro64-tofu-implicit-home-');
    write(repo, '.gitignore', '.bro/\n');
    write(repo, 'bro.config.ts', 'export default {}\n');
    const localDir = join(repo, '.bro');
    mkdirSync(localDir, { recursive: true });
    chmodSync(localDir, 0);
    try {
      const result = await resolveProjectConfigTrust({
        ...options(repo, home),
        interactive: false,
      });
      assert.equal(result.status, 'untrusted');
    } finally {
      chmodSync(localDir, 0o700);
    }
  });

  test('non-interactive untrusted setup degrades with exactly the structured warning shape', async () => {
    const { repo, home } = fixture();
    const result = await resolveProjectConfigTrust({
      ...options(repo, home),
      interactive: false,
      prompt: () => {
        throw new Error('non-interactive setup must never prompt');
      },
    });
    assert.equal(result.status, 'untrusted');
    assert.equal(result.trusted, false);
    assert.deepEqual(result.warning, {
      code: 'config.project_untrusted',
      path: join(repo, 'bro.config.ts'),
      fix: `bro trust ${repo}`,
    });
    assert.deepEqual(readTrustedConfigsStore({ homeDir: home }).entries, {});
  });

  test('CI opt-in trusts one invocation without consulting or writing the store', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(dirname(storePath), { recursive: true });
    writeFileSync(storePath, 'not json\n');
    const result = await resolveProjectConfigTrust({
      ...options(repo, home),
      env: { BRO_TRUST_PROJECT_CONFIG: '1' },
    });
    assert.equal(result.status, 'ci-opt-in');
    assert.equal(result.trusted, true);
    assert.equal(result.ciOptIn, true);
    assert.equal(ioReadRegularFileBytes(storePath).bytes.toString('utf8'), 'not json\n');
  });

  test('explicit approval, re-approval overwrite, and revoke are repository-keyed', () => {
    const { repo, home } = fixture();
    const first = approveProjectConfigTrust({
      ...options(repo, home),
      now: () => new Date('2027-01-02T03:04:05.000Z'),
    });
    write(repo, 'bro.config.ts', 'export default { aliases: { one: "@ns/three" } }\n');
    const second = approveProjectConfigTrust({
      ...options(repo, home),
      now: () => new Date('2027-01-03T03:04:05.000Z'),
    });
    assert.notEqual(first.sha256, second.sha256);
    const stored = readTrustedConfigsStore({ homeDir: home });
    assert.equal(Object.keys(stored.entries).length, 1);
    assert.equal(Object.values(stored.entries)[0]?.sha256, second.sha256);
    assert.equal(Object.values(stored.entries)[0]?.approvedAt, '2027-01-03T03:04:05.000Z');
    assert.deepEqual(revokeProjectConfigTrust({ ...options(repo, home) }), {
      repoRoot: repo,
      revoked: true,
    });
    assert.deepEqual(readTrustedConfigsStore({ homeDir: home }).entries, {});
    assert.deepEqual(revokeProjectConfigTrust({ ...options(repo, home) }), {
      repoRoot: repo,
      revoked: false,
    });
  });

  test('store corruption is loud and never grants trust', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(dirname(storePath), { recursive: true });
    writeFileSync(storePath, '{"version":1,"entries":[]}\n');
    assert.equal(
      await errorCode(() => resolveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
    assert.equal(
      await errorCode(async () => approveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
  });

  test('a syntactically impossible approvedAt timestamp is corruption', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(dirname(storePath), { recursive: true });
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        entries: {
          '/bad-date': { sha256: 'a'.repeat(64), approvedAt: '2027-02-30T03:04:05Z' },
        },
      })
    );
    assert.equal(
      await errorCode(() => resolveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
  });

  test('a directory at the store path is corruption, not an empty store', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(storePath, { recursive: true });
    assert.equal(
      await errorCode(() => resolveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
  });

  test('a symlinked store is corruption and its target is never followed', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(dirname(storePath), { recursive: true });
    const target = join(home, 'attacker-controlled-store.json');
    writeFileSync(target, '{"version":1,"entries":{}}\n');
    symlinkSync(target, storePath);
    assert.equal(
      await errorCode(() => resolveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
  });

  test('malformed entries are corruption even when another entry is valid', async () => {
    const { repo, home, storePath } = fixture();
    mkdirSync(dirname(storePath), { recursive: true });
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        entries: {
          '/valid': { sha256: 'a'.repeat(64), approvedAt: '2027-01-02T03:04:05Z' },
          '/bad': { sha256: 'not-sha', approvedAt: '2027-01-02T03:04:05Z' },
          '/extra': {
            sha256: 'b'.repeat(64),
            approvedAt: '2027-01-02T03:04:05Z',
            unexpected: true,
          },
        },
      })
    );
    assert.equal(
      await errorCode(() => resolveProjectConfigTrust({ ...options(repo, home) })),
      'config.trust_store_invalid'
    );
  });
});

describe('BRO-64 runtime drift probe', () => {
  test('rehashing layers is byte-level only and changed content emits one config.drift warning', () => {
    const { repo, home } = fixture();
    write(
      repo,
      'bro.config.ts',
      'process.env.BRO64_DRIFT_EXECUTED = "yes"\nexport default { aliases: { one: "@ns/one" } }\n'
    );
    const initial = hashSetupConfigLayers({ repoRoot: repo, homeDir: home });
    const lock = { ...createEmptyLock('test'), configHashes: initial };
    const lockPath = join(repo, '.bro', 'bro.lock');
    writeBroLockAtomic(lockPath, lock);
    write(repo, 'bro.config.ts', 'export default { aliases: { one: "@ns/two" } }\n');
    const verified = verifyRuntimeLock({
      lockPath,
      recomputeConfigHashes: () => hashSetupConfigLayers({ repoRoot: repo, homeDir: home }),
    });
    assert.equal(process.env.BRO64_DRIFT_EXECUTED, undefined);
    assert.equal(verified.lock !== null, true);
    assert.equal(verified.diagnostics.length, 1);
    assert.deepEqual(verified.diagnostics[0], {
      code: 'config.drift',
      severity: 'warning',
      message: 'config files changed since bro setup; using the last locked resolution',
      fix: 'bro setup',
      details: { layers: ['project'] },
    });
  });
});
