import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitTryBounded } from './git-bounded.ts';
import {
  type FetchedRegistry,
  type GitRegistrySource,
  fetchGitRegistry,
  parseRegistryIndex,
  registryCachePath,
  validateRegistryIndex,
} from './registry.ts';
import { SetupResolutionError } from './setup-error.ts';
import { tmpDir } from './testtmp.ts';

const SHA256 = 'a'.repeat(64);
const COMMIT = 'b'.repeat(40);

function validManifest() {
  return {
    version: 1,
    namespace: 'broject',
    plugins: [
      {
        name: 'search-sourcegraph',
        description: 'Sourcegraph search.provider implementation',
        versions: [
          {
            version: '1.2.0',
            artifact: {
              type: 'tarball',
              url: 'https://example.com/artifacts/search-sourcegraph-1.2.0.tgz',
              sha256: SHA256,
            },
            implements: [{ slot: '@broject/search.provider', semver: '^1' }],
            minCore: '0.5.0',
          },
        ],
      },
    ],
  };
}

function manifestText(value: unknown = validManifest()): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function errorDiagnostic(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError, `expected SetupResolutionError, got ${err}`);
    const diagnostic = err.diagnostics[0];
    assert.ok(diagnostic !== undefined);
    return diagnostic;
  }
  assert.fail('expected setup failure');
}

test('registry index accepts the specced schema-1 manifest shape', () => {
  const index = parseRegistryIndex(manifestText());
  assert.equal(index.version, 1);
  assert.equal(index.namespace, 'broject');
  assert.equal(index.plugins[0]?.name, 'search-sourcegraph');
  assert.equal(index.plugins[0]?.versions[0]?.artifact.sha256, SHA256);
  assert.equal(index.plugins[0]?.versions[0]?.minCore, '0.5.0');
});

test('registry index accepts an empty plugins array and full semver forms', () => {
  const manifest = validManifest();
  manifest.plugins[0].versions[0].version = '1.2.3-rc.1+build.7';
  manifest.plugins[0].versions[0].minCore = '0.5.0+core.build';
  const index = validateRegistryIndex(manifest);
  assert.equal(index.plugins[0]?.versions[0]?.version, '1.2.3-rc.1+build.7');
  assert.doesNotThrow(() => validateRegistryIndex({ version: 1, namespace: 'empty', plugins: [] }));
});

test('registry index accepts a git artifact pinned to a full commit object id', () => {
  const manifest = validManifest();
  const artifact = manifest.plugins[0].versions[0].artifact as {
    type: string;
    url: string;
    ref?: string;
  };
  artifact.type = 'git';
  artifact.url = 'https://example.com/plugins/search-sourcegraph.git';
  artifact.ref = COMMIT;
  const index = validateRegistryIndex(manifest);
  const gitArtifact = index.plugins[0]?.versions[0]?.artifact;
  assert.equal(gitArtifact.type, 'git');
  assert.equal(gitArtifact.ref, COMMIT);
});

const invalidManifestCases: [string, (manifest: ReturnType<typeof validManifest>) => void][] = [
  ['missing namespace', manifest => delete (manifest as { namespace?: string }).namespace],
  ['empty namespace', manifest => (manifest.namespace = '')],
  ['uppercase namespace', manifest => (manifest.namespace = 'Broject')],
  ['leading-hyphen namespace', manifest => (manifest.namespace = '-broject')],
  ['unknown root key', manifest => ((manifest as { extra?: boolean }).extra = true)],
  [
    'plugin-local namespace override',
    manifest => ((manifest.plugins[0] as { namespace?: string }).namespace = 'other'),
  ],
  [
    'missing artifact sha256',
    manifest => delete (manifest.plugins[0].versions[0].artifact as { sha256?: string }).sha256,
  ],
  [
    'short artifact sha256',
    manifest => (manifest.plugins[0].versions[0].artifact.sha256 = SHA256.slice(1)),
  ],
  [
    'uppercase artifact sha256',
    manifest => (manifest.plugins[0].versions[0].artifact.sha256 = SHA256.toUpperCase()),
  ],
  [
    'tarball carrying a git ref',
    manifest => ((manifest.plugins[0].versions[0].artifact as { ref?: string }).ref = COMMIT),
  ],
  [
    'floating git branch artifact ref',
    manifest => {
      const artifact = manifest.plugins[0].versions[0].artifact as { type: string; ref?: string };
      artifact.type = 'git';
      artifact.ref = 'main';
    },
  ],
  [
    'floating git tag artifact ref',
    manifest => {
      const artifact = manifest.plugins[0].versions[0].artifact as { type: string; ref?: string };
      artifact.type = 'git';
      artifact.ref = 'v1.2.0';
    },
  ],
  [
    'uppercase git artifact commit',
    manifest => {
      const artifact = manifest.plugins[0].versions[0].artifact as { type: string; ref?: string };
      artifact.type = 'git';
      artifact.ref = COMMIT.toUpperCase();
    },
  ],
  [
    'unknown artifact type',
    manifest => ((manifest.plugins[0].versions[0].artifact as { type: string }).type = 'zip'),
  ],
  [
    'unqualified implementation slot',
    manifest => (manifest.plugins[0].versions[0].implements[0].slot = 'search.provider'),
  ],
  [
    'implementation range is not caret-major',
    manifest => (manifest.plugins[0].versions[0].implements[0].semver = '>=1'),
  ],
  [
    'implementation range has a leading-zero major',
    manifest => (manifest.plugins[0].versions[0].implements[0].semver = '^01'),
  ],
  ['non-semver plugin version', manifest => (manifest.plugins[0].versions[0].version = '1.2')],
  ['leading-zero semver core', manifest => (manifest.plugins[0].versions[0].version = '1.02.0')],
  [
    'missing minCore',
    manifest => delete (manifest.plugins[0].versions[0] as { minCore?: string }).minCore,
  ],
  ['empty version list', manifest => (manifest.plugins[0].versions = [])],
  ['empty implements list', manifest => (manifest.plugins[0].versions[0].implements = [])],
];

for (const [name, mutate] of invalidManifestCases) {
  test(`registry index rejects ${name}`, () => {
    const manifest = validManifest();
    mutate(manifest);
    const diagnostic = errorDiagnostic(() => validateRegistryIndex(manifest));
    assert.equal(diagnostic.code, 'registry.index_invalid');
    assert.ok(Array.isArray(diagnostic.details?.issues));
  });
}

test('registry index rejects duplicate strict-JSON object keys', () => {
  const duplicated = manifestText().replace('"plugins": [', '"plugins": [],\n  "plugins": [');
  const diagnostic = errorDiagnostic(() => parseRegistryIndex(duplicated));
  assert.equal(diagnostic.code, 'registry.index_invalid');
  assert.match(diagnostic.message, /duplicate object key/);
});

test('registry index rejects duplicate plugin names and duplicate version numbers', () => {
  const duplicatePlugin = validManifest();
  duplicatePlugin.plugins.push(structuredClone(duplicatePlugin.plugins[0]));
  assert.equal(
    errorDiagnostic(() => validateRegistryIndex(duplicatePlugin)).code,
    'registry.index_invalid'
  );

  const duplicateVersion = validManifest();
  duplicateVersion.plugins[0].versions.push(
    structuredClone(duplicateVersion.plugins[0].versions[0])
  );
  assert.equal(
    errorDiagnostic(() => validateRegistryIndex(duplicateVersion)).code,
    'registry.index_invalid'
  );
});

test('registry index rejects non-strict JSON and oversized text with named diagnostics', () => {
  assert.equal(
    errorDiagnostic(() => parseRegistryIndex('{ "version": 1, }')).code,
    'registry.index_invalid'
  );
  assert.equal(
    errorDiagnostic(() => parseRegistryIndex(` ${' '.repeat(1024 * 1024)}`)).code,
    'registry.index_too_large'
  );
});

interface GitFixtureCommand {
  dir: string;
  args: string[];
}

function git(command: GitFixtureCommand): string {
  return execFileSync('git', ['-C', command.dir, ...command.args], { encoding: 'utf8' }).trim();
}

function manifestBytesWithInvalidUtf8(): Buffer {
  const text = manifestText();
  const mark = text.indexOf('Sourcegraph');
  assert.notEqual(mark, -1);
  return Buffer.concat([
    Buffer.from(text.slice(0, mark + 3)),
    Buffer.from([0xff]),
    Buffer.from(text.slice(mark + 3)),
  ]);
}

interface RegistryRepoFixtureInput {
  name: string;
  manifest?: unknown;
  manifestBytes?: Buffer;
}

function initEmptyGitRepo(repo: string): void {
  git({ dir: repo, args: ['init', '--quiet'] });
  git({ dir: repo, args: ['config', 'user.email', 'bro@example.com'] });
  git({ dir: repo, args: ['config', 'user.name', 'bro test'] });
}

function initRegistryRepo(input: RegistryRepoFixtureInput): { repo: string; head: string } {
  const manifest = input.manifest ?? validManifest();
  const repo = tmpDir(`bro-registry-${input.name}-`);
  initEmptyGitRepo(repo);
  writeFileSync(join(repo, 'marketplace.json'), input.manifestBytes ?? manifestText(manifest));
  git({ dir: repo, args: ['add', 'marketplace.json'] });
  git({ dir: repo, args: ['commit', '--quiet', '-m', 'initial registry'] });
  return { repo, head: git({ dir: repo, args: ['rev-parse', 'HEAD'] }) };
}

interface RewriteRegistryInput {
  repo: string;
  description: string;
}

function rewriteRegistry(input: RewriteRegistryInput): string {
  const manifest = validManifest();
  manifest.plugins[0].description = input.description;
  writeFileSync(join(input.repo, 'marketplace.json'), manifestText(manifest));
  git({ dir: input.repo, args: ['add', 'marketplace.json'] });
  git({ dir: input.repo, args: ['commit', '--quiet', '-m', input.description] });
  return git({ dir: input.repo, args: ['rev-parse', 'HEAD'] });
}

interface RegistrySourceFixtureInput {
  repo: string;
  ref?: string;
}

function sourceFor(input: RegistrySourceFixtureInput): GitRegistrySource {
  return { name: 'test', url: input.repo, ...(input.ref === undefined ? {} : { ref: input.ref }) };
}

interface FetchOkInput {
  source: GitRegistrySource;
  cacheRoot: string;
}

function fetchOk(input: FetchOkInput): FetchedRegistry {
  return fetchGitRegistry(input.source, { cacheRoot: input.cacheRoot, timeoutMs: 10_000 });
}

test('git registry fetch clones a pinned commit and parses marketplace.json from its blob', () => {
  const fixture = initRegistryRepo({ name: 'clone' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  const fetched = fetchOk({
    source: sourceFor({ repo: fixture.repo, ref: fixture.head }),
    cacheRoot,
  });
  assert.equal(fetched.revision, fixture.head);
  assert.equal(fetched.cachePath, registryCachePath({ url: fixture.repo, cacheRoot }));
  assert.equal(fetched.index.namespace, 'broject');
  assert.equal(fetched.offlineCache, false);
  assert.deepEqual(fetched.diagnostics, []);
  assert.equal(
    git({ dir: fetched.cachePath, args: ['rev-parse', '--is-bare-repository'] }),
    'true'
  );
});

test('git registry fetch resolves the remote default branch when ref is absent', () => {
  const fixture = initRegistryRepo({ name: 'default' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  const fetched = fetchOk({ source: sourceFor({ repo: fixture.repo }), cacheRoot });
  assert.equal(fetched.revision, fixture.head);
});

test('git registry fetch rejects invalid UTF-8 instead of lossy-decoding manifest bytes', () => {
  const fixture = initRegistryRepo({
    name: 'invalid-utf8',
    manifestBytes: manifestBytesWithInvalidUtf8(),
  });
  const diagnostic = errorDiagnostic(() =>
    fetchOk({
      source: sourceFor({ repo: fixture.repo, ref: fixture.head }),
      cacheRoot: tmpDir('bro-registry-cache-'),
    })
  );
  assert.equal(diagnostic.code, 'registry.index_invalid');
  assert.match(diagnostic.message, /not valid UTF-8/);
});

test('git registry fetch resolves the default branch from the fetched snapshot across a remote-head race', () => {
  const fixture = initRegistryRepo({ name: 'default-race' });
  let advanced = false;
  const advancingGit = (args: string[], options: Parameters<typeof gitTryBounded>[1]) => {
    if (args.includes('ls-remote') && !advanced) {
      rewriteRegistry({ repo: fixture.repo, description: 'advanced during resolution' });
      advanced = true;
    }
    return gitTryBounded(args, options);
  };
  const fetched = fetchGitRegistry(sourceFor({ repo: fixture.repo }), {
    cacheRoot: tmpDir('bro-registry-cache-'),
    timeoutMs: 10_000,
    git: advancingGit,
  });
  assert.equal(fetched.revision, fixture.head);
});

test('git registry fetch refreshes a floating source ref but records only the resolved commit', () => {
  const fixture = initRegistryRepo({ name: 'refresh' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  const branch = git({ dir: fixture.repo, args: ['branch', '--show-current'] });
  const first = fetchOk({ source: sourceFor({ repo: fixture.repo, ref: branch }), cacheRoot });
  assert.equal(first.revision, fixture.head);
  const secondHead = rewriteRegistry({ repo: fixture.repo, description: 'second registry state' });
  const second = fetchOk({ source: sourceFor({ repo: fixture.repo, ref: branch }), cacheRoot });
  assert.equal(second.revision, secondHead);
  assert.equal(second.index.plugins[0]?.description, 'second registry state');
});

test('git registry fetch enforces a pinned revision even after the branch moves', () => {
  const fixture = initRegistryRepo({ name: 'pinned' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  rewriteRegistry({ repo: fixture.repo, description: 'newer unpinned state' });
  const fetched = fetchOk({
    source: sourceFor({ repo: fixture.repo, ref: fixture.head }),
    cacheRoot,
  });
  assert.equal(fetched.revision, fixture.head);
  assert.notEqual(fetched.index.plugins[0]?.description, 'newer unpinned state');
});

test('git registry fetch validates the index at the fetched revision and carries provenance', () => {
  const invalid = validManifest() as { namespace?: string };
  delete invalid.namespace;
  const fixture = initRegistryRepo({ name: 'invalid', manifest: invalid });
  const cacheRoot = tmpDir('bro-registry-cache-');
  const diagnostic = errorDiagnostic(() =>
    fetchOk({ source: sourceFor({ repo: fixture.repo, ref: fixture.head }), cacheRoot })
  );
  assert.equal(diagnostic.code, 'registry.index_invalid');
  assert.equal(diagnostic.details?.source, 'test');
  assert.equal(diagnostic.details?.revision, fixture.head);
  assert.equal(diagnostic.details?.cachePath, registryCachePath({ url: fixture.repo, cacheRoot }));
});

test('git registry fetch fails registry.index_missing when the revision has no root manifest', () => {
  const repo = tmpDir('bro-registry-missing-');
  initEmptyGitRepo(repo);
  writeFileSync(join(repo, 'README'), 'not a registry\n');
  git({ dir: repo, args: ['add', 'README'] });
  git({ dir: repo, args: ['commit', '--quiet', '-m', 'not a registry'] });
  const head = git({ dir: repo, args: ['rev-parse', 'HEAD'] });
  const diagnostic = errorDiagnostic(() =>
    fetchOk({ source: sourceFor({ repo, ref: head }), cacheRoot: tmpDir('bro-registry-cache-') })
  );
  assert.equal(diagnostic.code, 'registry.index_missing');
});

test('git registry fetch resolves an exact custom ref outside heads and tags', () => {
  const fixture = initRegistryRepo({ name: 'custom-ref' });
  git({ dir: fixture.repo, args: ['update-ref', 'refs/registries/stable', fixture.head] });
  const fetched = fetchOk({
    source: sourceFor({ repo: fixture.repo, ref: 'refs/registries/stable' }),
    cacheRoot: tmpDir('bro-registry-cache-'),
  });
  assert.equal(fetched.revision, fixture.head);
});

test('git registry fetch fails registry.revision_not_found for an absent source ref', () => {
  const fixture = initRegistryRepo({ name: 'missing-ref' });
  const diagnostic = errorDiagnostic(() =>
    fetchOk({
      source: sourceFor({ repo: fixture.repo, ref: 'does-not-exist' }),
      cacheRoot: tmpDir('bro-registry-cache-'),
    })
  );
  assert.equal(diagnostic.code, 'registry.revision_not_found');
});

test('git registry fetch fails registry.ambiguous_ref when one name is both branch and tag', () => {
  const fixture = initRegistryRepo({ name: 'ambiguous' });
  git({ dir: fixture.repo, args: ['branch', 'dual'] });
  git({ dir: fixture.repo, args: ['tag', 'dual'] });
  const diagnostic = errorDiagnostic(() =>
    fetchOk({
      source: sourceFor({ repo: fixture.repo, ref: 'dual' }),
      cacheRoot: tmpDir('bro-registry-cache-'),
    })
  );
  assert.equal(diagnostic.code, 'registry.ambiguous_ref');
});

test('git registry fetch reports clone transport failure with source provenance', () => {
  const cloneFailingGit = () => ({
    code: 128,
    out: '',
    err: 'fatal: unable to connect: Could not resolve host: registry.example.invalid',
    stdout: Buffer.alloc(0),
    outputLimited: false,
  });
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'clone-failure', url: 'https://registry.example.invalid/bro/registry.git' },
      { cacheRoot: tmpDir('bro-registry-cache-'), timeoutMs: 10_000, git: cloneFailingGit }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_failed');
  assert.equal(diagnostic.details?.operation, 'clone');
  assert.equal(diagnostic.details?.source, 'clone-failure');
  assert.match(String(diagnostic.details?.cause), /Could not resolve host/);
});

test('git registry fetch fails registry.cache_invalid instead of replacing foreign cache content', () => {
  const fixture = initRegistryRepo({ name: 'foreign-cache' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  const cachePath = registryCachePath({ url: fixture.repo, cacheRoot });
  mkdirSync(cachePath, { recursive: true });
  writeFileSync(join(cachePath, 'not-git'), 'foreign\n');
  const diagnostic = errorDiagnostic(() =>
    fetchOk({ source: sourceFor({ repo: fixture.repo, ref: fixture.head }), cacheRoot })
  );
  assert.equal(diagnostic.code, 'registry.cache_invalid');
});

function networkFailingGit(args: string[], options: Parameters<typeof gitTryBounded>[1]) {
  if (args.includes('fetch')) {
    return {
      code: 128,
      out: '',
      err: 'fatal: unable to connect: Could not resolve host: registry.example.invalid',
      stdout: Buffer.alloc(0),
      outputLimited: false,
    };
  }
  return gitTryBounded(args, options);
}

interface SeedCacheInput {
  cacheRoot: string;
  fakeUrl: string;
  localRepo: string;
}

function seedCacheForFakeRemote(input: SeedCacheInput): void {
  const cachePath = registryCachePath({ url: input.fakeUrl, cacheRoot: input.cacheRoot });
  mkdirSync(input.cacheRoot, { recursive: true });
  execFileSync('git', ['clone', '--bare', '--quiet', '--', input.localRepo, cachePath]);
}

test('git registry fetch fetches a pinned commit reachable only through a newer custom ref', () => {
  const fixture = initRegistryRepo({ name: 'pin-custom-only' });
  const cacheRoot = tmpDir('bro-registry-cache-');
  fetchOk({ source: sourceFor({ repo: fixture.repo, ref: fixture.head }), cacheRoot });
  const pinnedHead = rewriteRegistry({
    repo: fixture.repo,
    description: 'custom-only pinned state',
  });
  git({ dir: fixture.repo, args: ['update-ref', 'refs/registries/new', pinnedHead] });
  git({ dir: fixture.repo, args: ['reset', '--hard', '--quiet', fixture.head] });
  const fetched = fetchOk({
    source: sourceFor({ repo: fixture.repo, ref: pinnedHead }),
    cacheRoot,
  });
  assert.equal(fetched.revision, pinnedHead);
  assert.equal(fetched.index.plugins[0]?.description, 'custom-only pinned state');
});

test('git registry fetch uses a cached custom ref when its exact refresh fails offline', () => {
  const fixture = initRegistryRepo({ name: 'offline-custom-ref' });
  const customRef = 'refs/registries/stable';
  git({ dir: fixture.repo, args: ['update-ref', customRef, fixture.head] });
  const fakeUrl = 'https://registry.example.invalid/bro/registry.git';
  const cacheRoot = tmpDir('bro-registry-cache-');
  seedCacheForFakeRemote({ cacheRoot, fakeUrl, localRepo: fixture.repo });
  const customRefSpec = `+${customRef}:${customRef}`;
  execFileSync('git', [
    '-C',
    registryCachePath({ url: fakeUrl, cacheRoot }),
    'fetch',
    '--quiet',
    'origin',
    customRefSpec,
  ]);
  const customFailingGit = (args: string[], options: Parameters<typeof gitTryBounded>[1]) => {
    if (args.includes(customRefSpec)) {
      return {
        code: 128,
        out: '',
        err: 'fatal: unable to connect: Could not resolve host: registry.example.invalid',
        stdout: Buffer.alloc(0),
        outputLimited: false,
      };
    }
    return gitTryBounded(args, options);
  };
  const fetched = fetchGitRegistry(
    { name: 'test', url: fakeUrl, ref: customRef },
    { cacheRoot, timeoutMs: 10_000, git: customFailingGit }
  );
  assert.equal(fetched.offlineCache, true);
  assert.equal(fetched.revision, fixture.head);
  assert.equal(fetched.diagnostics[0]?.code, 'registry.offline_cache');
});

test('git registry fetch uses a cached explicit ref only with one offline-cache warning', () => {
  const fixture = initRegistryRepo({ name: 'offline' });
  const fakeUrl = 'https://registry.example.invalid/bro/registry.git';
  const cacheRoot = tmpDir('bro-registry-cache-');
  seedCacheForFakeRemote({ cacheRoot, fakeUrl, localRepo: fixture.repo });
  const fetched = fetchGitRegistry(
    {
      name: 'test',
      url: fakeUrl,
      ref: git({ dir: fixture.repo, args: ['branch', '--show-current'] }),
    },
    { cacheRoot, timeoutMs: 10_000, git: networkFailingGit }
  );
  assert.equal(fetched.offlineCache, true);
  assert.equal(fetched.revision, fixture.head);
  assert.equal(fetched.diagnostics.length, 1);
  assert.equal(fetched.diagnostics[0]?.code, 'registry.offline_cache');
  assert.equal(fetched.diagnostics[0]?.severity, 'warning');
});

test('git registry fetch does not turn non-network transport failure into cached success', () => {
  const fixture = initRegistryRepo({ name: 'auth-failure' });
  const fakeUrl = 'https://registry.example.invalid/bro/registry.git';
  const cacheRoot = tmpDir('bro-registry-cache-');
  seedCacheForFakeRemote({ cacheRoot, fakeUrl, localRepo: fixture.repo });
  const authFailingGit = (args: string[], options: Parameters<typeof gitTryBounded>[1]) => {
    if (!args.includes('fetch')) return gitTryBounded(args, options);
    return {
      code: 128,
      out: '',
      err: 'fatal: authentication failed',
      stdout: Buffer.alloc(0),
      outputLimited: false,
    };
  };
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      {
        name: 'test',
        url: fakeUrl,
        ref: git({ dir: fixture.repo, args: ['branch', '--show-current'] }),
      },
      { cacheRoot, timeoutMs: 10_000, git: authFailingGit }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_failed');
});

test('git registry offline fallback does not start another fetch for an uncached pinned commit', () => {
  const fixture = initRegistryRepo({ name: 'offline-pin-miss' });
  const fakeUrl = 'https://registry.example.invalid/bro/registry.git';
  const cacheRoot = tmpDir('bro-registry-cache-');
  seedCacheForFakeRemote({ cacheRoot, fakeUrl, localRepo: fixture.repo });
  let fetchAttempts = 0;
  const countingNetworkFailure = (args: string[], options: Parameters<typeof gitTryBounded>[1]) => {
    if (args.includes('fetch')) fetchAttempts += 1;
    return networkFailingGit(args, options);
  };
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: fakeUrl, ref: 'c'.repeat(40) },
      { cacheRoot, timeoutMs: 10_000, git: countingNetworkFailure }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_failed');
  assert.equal(fetchAttempts, 1);
});

test('git registry offline fallback requires the explicit pinned source ref', () => {
  const fixture = initRegistryRepo({ name: 'offline-unpinned' });
  const fakeUrl = 'https://registry.example.invalid/bro/registry.git';
  const cacheRoot = tmpDir('bro-registry-cache-');
  seedCacheForFakeRemote({ cacheRoot, fakeUrl, localRepo: fixture.repo });
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: fakeUrl },
      { cacheRoot, timeoutMs: 10_000, git: networkFailingGit }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_failed');
});

test('git registry fetch enforces the bounded manifest size at the git object read', () => {
  const fixture = initRegistryRepo({ name: 'too-large' });
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(sourceFor({ repo: fixture.repo, ref: fixture.head }), {
      cacheRoot: tmpDir('bro-registry-cache-'),
      timeoutMs: 10_000,
      maxIndexBytes: 16,
    })
  );
  assert.equal(diagnostic.code, 'registry.index_too_large');
});

test('git registry fetch rejects a relative cache root before invoking git', () => {
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: '/tmp/registry.git', ref: 'main' },
      { cacheRoot: 'relative-cache' }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_options_invalid');
});

test('git registry source rejects transport-helper indirection before invoking git', () => {
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: 'custom::sh -c evil', ref: 'main' },
      { cacheRoot: tmpDir('bro-registry-cache-') }
    )
  );
  assert.equal(diagnostic.code, 'registry.source_invalid');
});

test('git registry source does not mistake an IPv6 literal for transport indirection', () => {
  const cloneFailingGit = () => ({
    code: 128,
    out: '',
    err: 'fatal: network is unreachable',
    stdout: Buffer.alloc(0),
    outputLimited: false,
  });
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: 'ssh://git@[2001:db8::1]/registry.git', ref: 'main' },
      { cacheRoot: tmpDir('bro-registry-cache-'), git: cloneFailingGit }
    )
  );
  assert.equal(diagnostic.code, 'registry.fetch_failed');
});

test('git registry diagnostic does not leak credentials from malformed HTTP URLs', () => {
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: 'https://token@example invalid/registry.git', ref: 'main' },
      { cacheRoot: tmpDir('bro-registry-cache-') }
    )
  );
  assert.equal(diagnostic.code, 'registry.source_invalid');
  assert.equal(JSON.stringify(diagnostic.details).includes('token'), false);
});

test('git registry source rejects embedded HTTP credentials before invoking git', () => {
  const diagnostic = errorDiagnostic(() =>
    fetchGitRegistry(
      { name: 'test', url: 'https://token@example.invalid/registry.git', ref: 'main' },
      { cacheRoot: tmpDir('bro-registry-cache-') }
    )
  );
  assert.equal(diagnostic.code, 'registry.source_invalid');
});
