import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { materializeRegistryArtifact, materializeResolutionArtifacts } from './artifact-fetch.ts';
import { gitTryBounded } from './git-bounded.ts';
import {
  resolveBroLock,
  type ResolutionPlugin,
  SetupResolutionError,
  type SetupDiagnostic,
} from './resolution.ts';
import { TEST_QUERY_CONTRACT as QUERY } from './test-contracts.ts';
import { makeTestTree } from './test-tree.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0');
}

function tarHeader(path: string, size: number, mode: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(path, 0, 'utf8');
  header.write(octal(mode, 8), 100, 'latin1');
  header.write(octal(0, 8), 108, 'latin1');
  header.write(octal(0, 8), 116, 'latin1');
  header.write(octal(size, 12), 124, 'latin1');
  header.write(octal(0, 12), 136, 'latin1');
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(octal(checksum, 7), 148, 'latin1');
  header[155] = 0x20;
  return header;
}

function tarArchive(files: Record<string, { content: string; mode?: number }>): Buffer {
  const parts: Buffer[] = [];
  for (const [path, file] of Object.entries(files)) {
    const content = Buffer.from(file.content, 'utf8');
    parts.push(tarHeader(path, content.length, file.mode ?? 0o644), content);
    const padding = (512 - (content.length % 512)) % 512;
    if (padding > 0) parts.push(Buffer.alloc(padding));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

function makeTree(name: string, files: Record<string, string>): { path: string; treeHash: string } {
  return makeTestTree('bro-artifact-', name, files);
}

function pluginFor(
  treeHash: string,
  artifact: { type: 'tarball'; url: string } | { type: 'git'; url: string; ref: string }
): ResolutionPlugin {
  return {
    ref: '@broject/search',
    version: '1.2.0',
    origin: {
      type: 'registry',
      registry: 'private',
      source: 'corp',
      treeHash,
      artifact,
    },
    implements: [{ slot: QUERY.id, semver: '^2' }],
  };
}

async function asyncError(fn: () => Promise<unknown>): Promise<SetupResolutionError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof SetupResolutionError, `expected SetupResolutionError, got ${err}`);
    return err;
  }
  assert.fail('expected artifact fetch to fail');
}

function firstDiagnostic(err: SetupResolutionError): SetupDiagnostic {
  const diagnostic = err.diagnostics[0];
  assert.ok(diagnostic !== undefined, 'expected a structured artifact diagnostic');
  return diagnostic;
}

async function serve(
  handler: RequestListener
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}/artifact.tgz`,
    close: async () => {
      await new Promise<void>(resolve => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

async function serveOnce(
  body: Buffer,
  status = 200
): Promise<{ url: string; close: () => Promise<void> }> {
  return serve((_req, res) => {
    res.statusCode = status;
    res.end(body);
  });
}

function fetchOptions() {
  return { artifactCacheRoot: tmpDir('bro-artifact-cache-'), timeoutMs: 5000 };
}

test('tarball artifacts are fetched, gzip-decoded, tree-verified, and promoted by pinned hash', async () => {
  const files = {
    'index.js': { content: 'export {}\n', mode: 0o755 },
    'lib/sibling.js': { content: 'export const sibling = true\n' },
  };
  const archive = gzipSync(tarArchive(files));
  const server = await serveOnce(archive);
  try {
    const expected = makeTree('expected', {
      'index.js': 'export {}\n',
      'lib/sibling.js': 'export const sibling = true\n',
    });
    chmodSync(join(expected.path, 'index.js'), 0o755);
    expected.treeHash = hashPluginTree(expected.path).treeHash;
    const plugin = pluginFor(expected.treeHash, { type: 'tarball', url: server.url });
    const fetched = await materializeRegistryArtifact(plugin, fetchOptions());
    assert.equal(hashPluginTree(fetched.artifactPath).treeHash, expected.treeHash);
    assert.match(fetched.artifactPath, new RegExp(`${expected.treeHash}$`));

    const resolvedInput = await materializeResolutionArtifacts(
      {
        coreVersion: '0.3.4',
        contracts: [QUERY],
        plugins: [plugin],
        slots: { [QUERY.id]: { mode: 'multi', active: [plugin.ref] } },
      },
      fetchOptions()
    );
    const resolved = resolveBroLock(resolvedInput.input);
    assert.deepEqual(resolved.lock.slots[QUERY.id]?.active, [plugin.ref]);
  } finally {
    await server.close();
  }
});

test('tarball artifact downloads follow a bounded relative redirect chain', async () => {
  const archive = gzipSync(tarArchive({ 'index.js': { content: 'export {}\n' } }));
  const server = await serve((req, res) => {
    if (req.url !== '/final.tgz') {
      res.writeHead(302, { location: '/final.tgz' });
      res.end();
      return;
    }
    res.end(archive);
  });
  try {
    const expected = makeTree('redirect-expected', { 'index.js': 'export {}\n' });
    const plugin = pluginFor(expected.treeHash, { type: 'tarball', url: server.url });
    const fetched = await materializeRegistryArtifact(plugin, fetchOptions());
    assert.equal(hashPluginTree(fetched.artifactPath).treeHash, expected.treeHash);
  } finally {
    await server.close();
  }
});

test('a tampered sibling inside a fetched tarball fails with fetch.hash_mismatch and provenance', async () => {
  const archive = gzipSync(
    tarArchive({
      'index.js': { content: 'export {}\n' },
      'sibling.js': { content: 'tampered\n' },
    })
  );
  const server = await serveOnce(archive);
  try {
    const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: server.url });
    const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
    const diagnostic = firstDiagnostic(err);
    assert.equal(diagnostic.code, 'fetch.hash_mismatch');
    assert.equal(diagnostic.plugin, plugin.ref);
    assert.equal(diagnostic.details?.expected, '0'.repeat(64));
    assert.match(String(diagnostic.details?.actual), /^[0-9a-f]{64}$/);
    assert.equal(diagnostic.details?.artifactType, 'tarball');
    assert.equal(diagnostic.details?.url, `${server.url}`);
  } finally {
    await server.close();
  }
});

test('a malformed archive aborts before verification with provenance', async () => {
  const malformed = await serveOnce(Buffer.from('not a tar archive'));
  try {
    const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: malformed.url });
    const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
    const diagnostic = firstDiagnostic(err);
    assert.equal(diagnostic.code, 'fetch.artifact_invalid');
    assert.equal(diagnostic.details?.artifactType, 'tarball');
  } finally {
    await malformed.close();
  }
});

test('an over-bound gzip artifact aborts before extraction', async () => {
  const bomb = await serveOnce(gzipSync(tarArchive({ 'large.js': { content: 'x'.repeat(4096) } })));
  try {
    const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: bomb.url });
    const err = await asyncError(() =>
      materializeRegistryArtifact(plugin, { ...fetchOptions(), maxArtifactBytes: 1024 })
    );
    assert.equal(firstDiagnostic(err).code, 'fetch.artifact_too_large');
  } finally {
    await bomb.close();
  }
});

test('an HTTP artifact transport failure carries status and plugin provenance', async () => {
  const broken = await serveOnce(Buffer.from('missing'), 503);
  try {
    const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: broken.url });
    const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
    const diagnostic = firstDiagnostic(err);
    assert.equal(diagnostic.code, 'fetch.artifact_failed');
    assert.equal(diagnostic.details?.status, 503);
    assert.equal(diagnostic.plugin, plugin.ref);
  } finally {
    await broken.close();
  }
});

const DEFAULT_GIT_ARTIFACT_FILES = {
  'index.js': 'export {}\n',
  'lib/sibling.js': 'export const sibling = true\n',
} as const;

function writeRepoFiles(repo: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function commitArtifactRepo(repo: string): string {
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=Bro Test',
    '-c',
    'user.email=bro@example.com',
    'commit',
    '--quiet',
    '-m',
    'artifact',
  ]);
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function makeGitArtifactRepo(files: Record<string, string> = DEFAULT_GIT_ARTIFACT_FILES): {
  url: string;
  ref: string;
  treeHash: string;
} {
  const repo = tmpDir('bro-artifact-git-');
  execFileSync('git', ['init', '--quiet', repo]);
  writeRepoFiles(repo, files);
  const ref = commitArtifactRepo(repo);
  const tree = makeTree('git-expected', files);
  return { url: repo, ref, treeHash: tree.treeHash };
}

test('git artifacts reuse pinned shallow bare-cache machinery and verify the archived tree', async () => {
  const artifact = makeGitArtifactRepo();
  const plugin = pluginFor(artifact.treeHash, {
    type: 'git',
    url: artifact.url,
    ref: artifact.ref,
  });
  const gitCalls: string[][] = [];
  const git: typeof gitTryBounded = (args, options) => {
    gitCalls.push(args);
    return gitTryBounded(args, options);
  };
  const fetched = await materializeRegistryArtifact(plugin, { ...fetchOptions(), git });
  assert.equal(hashPluginTree(fetched.artifactPath).treeHash, artifact.treeHash);
  assert.equal(
    readFileSync(join(fetched.artifactPath, 'lib', 'sibling.js'), 'utf8'),
    'export const sibling = true\n'
  );
  assert.equal(
    gitCalls.some(args => args.includes('clone')),
    false
  );
  const fetchCall = gitCalls.find(args => args.includes('fetch'));
  assert.equal(fetchCall?.includes('--depth=1'), true);
});

test('pinned git artifact object caches are independent per commit', async () => {
  const repo = tmpDir('bro-artifact-git-pins-');
  execFileSync('git', ['init', '--quiet', repo]);
  writeRepoFiles(repo, { 'index.js': 'export const version = 1\n' });
  const firstRef = commitArtifactRepo(repo);
  writeRepoFiles(repo, { 'index.js': 'export const version = 2\n' });
  const secondRef = commitArtifactRepo(repo);
  const secondTree = makeTree('git-second-pin', { 'index.js': 'export const version = 2\n' });
  const firstTree = makeTree('git-first-pin', { 'index.js': 'export const version = 1\n' });
  const cacheRoot = tmpDir('bro-artifact-independent-cache-');
  const gitCalls: string[][] = [];
  const git: typeof gitTryBounded = (args, options) => {
    gitCalls.push(args);
    return gitTryBounded(args, options);
  };
  const options = { artifactCacheRoot: cacheRoot, timeoutMs: 5000, git };
  const first = pluginFor(firstTree.treeHash, { type: 'git', url: repo, ref: firstRef });
  const second = pluginFor(secondTree.treeHash, { type: 'git', url: repo, ref: secondRef });
  const [firstFetched, secondFetched] = [
    await materializeRegistryArtifact(first, options),
    await materializeRegistryArtifact(second, options),
  ];
  assert.equal(hashPluginTree(firstFetched.artifactPath).treeHash, firstTree.treeHash);
  assert.equal(hashPluginTree(secondFetched.artifactPath).treeHash, secondTree.treeHash);
  const initPaths = gitCalls.filter(args => args.includes('init')).map(args => args.at(-1));
  assert.equal(initPaths.length, 2);
  assert.notEqual(initPaths[0], initPaths[1]);
});

function withGlobalGitConfig<T>(configPath: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = configPath;
  return run().finally(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    if (previous !== undefined) process.env.GIT_CONFIG_GLOBAL = previous;
  });
}

test('git archive ignores host core.autocrlf configuration while preserving pinned bytes', async () => {
  const artifact = makeGitArtifactRepo({
    'a.txt': 'alpha\n',
    '.gitattributes': '*.txt text\n',
  });
  const configRoot = tmpDir('bro-artifact-gitconfig-');
  const configPath = join(configRoot, 'gitconfig');
  writeFileSync(configPath, '[core]\n\tautocrlf = true\n', 'utf8');
  const plugin = pluginFor(artifact.treeHash, {
    type: 'git',
    url: artifact.url,
    ref: artifact.ref,
  });
  const fetched = await withGlobalGitConfig(configPath, () =>
    materializeRegistryArtifact(plugin, fetchOptions())
  );
  assert.equal(hashPluginTree(fetched.artifactPath).treeHash, artifact.treeHash);
  assert.equal(readFileSync(join(fetched.artifactPath, 'a.txt'), 'utf8'), 'alpha\n');
});

function highEntropyPayload(): string {
  let payload = '';
  for (let index = 0; index < 64; index += 1) {
    payload += createHash('sha256').update(`artifact-payload-${index}`, 'utf8').digest('hex');
  }
  return payload;
}

test('an oversized pinned git object cache is rejected before archive access', async () => {
  const artifact = makeGitArtifactRepo({
    'index.js': `export const payload = '${highEntropyPayload()}'\n`,
  });
  const plugin = pluginFor(artifact.treeHash, {
    type: 'git',
    url: artifact.url,
    ref: artifact.ref,
  });
  const err = await asyncError(() =>
    materializeRegistryArtifact(plugin, { ...fetchOptions(), maxArtifactBytes: 1024 })
  );
  const diagnostic = firstDiagnostic(err);
  assert.equal(diagnostic.code, 'fetch.artifact_too_large');
  const cause = diagnostic.details?.cause;
  assert.ok(typeof cause === 'object' && cause !== null, 'expected structured git cache cause');
  assert.equal(
    (cause as { message?: unknown }).message,
    'artifact git object cache exceeds its byte bound'
  );
});

test('git artifact transport failure aborts with artifact and revision provenance', async () => {
  const plugin = pluginFor('0'.repeat(64), {
    type: 'git',
    url: 'https://example.com/plugins/search.git?token=secret#fragment',
    ref: 'a'.repeat(40),
  });
  const err = await asyncError(() =>
    materializeRegistryArtifact(plugin, {
      ...fetchOptions(),
      git: (args, gitOptions) => {
        if (!args.includes('fetch')) return gitTryBounded(args, gitOptions);
        return {
          code: 128,
          out: '',
          err: 'fatal: network is unreachable',
          stdout: Buffer.alloc(0),
          outputLimited: false,
        };
      },
    })
  );
  const diagnostic = firstDiagnostic(err);
  assert.equal(diagnostic.code, 'fetch.artifact_failed');
  assert.equal(diagnostic.details?.artifactType, 'git');
  assert.equal(diagnostic.details?.ref, 'a'.repeat(40));
  assert.equal(diagnostic.plugin, plugin.ref);
  const rendered = JSON.stringify(diagnostic.details);
  assert.equal(rendered.includes('token=secret'), false);
  assert.equal(rendered.includes('fragment'), false);
});

test('a non-commit git artifact ref is invalid before transport access', async () => {
  const plugin = pluginFor('0'.repeat(64), {
    type: 'git',
    url: join(tmpDir('bro-artifact-missing-repo-'), 'absent.git'),
    ref: 'main',
  });
  const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
  assert.equal(firstDiagnostic(err).code, 'fetch.artifact_invalid');
  assert.equal(firstDiagnostic(err).plugin, plugin.ref);
});

test('a later artifact failure preserves earlier offline-cache diagnostics', async () => {
  const artifact = makeGitArtifactRepo();
  const cacheRoot = tmpDir('bro-artifact-cache-offline-');
  const first = pluginFor(artifact.treeHash, { type: 'git', url: artifact.url, ref: artifact.ref });
  first.ref = '@broject/a-artifact';
  const options = { artifactCacheRoot: cacheRoot, timeoutMs: 5000 };
  await materializeRegistryArtifact(first, options);

  const second = pluginFor('0'.repeat(64), {
    type: 'tarball',
    url: 'http://127.0.0.1:1/unreachable.tgz',
  });
  second.ref = '@broject/z-artifact';
  const offlineGit: typeof gitTryBounded = (args, gitOptions) => {
    if (args.includes('fetch')) {
      return {
        code: 128,
        out: '',
        err: 'fatal: network is unreachable',
        stdout: Buffer.alloc(0),
        outputLimited: false,
      };
    }
    return gitTryBounded(args, gitOptions);
  };
  const err = await asyncError(() =>
    materializeResolutionArtifacts(
      { coreVersion: '0.3.4', contracts: [QUERY], plugins: [first, second] },
      { ...options, git: offlineGit }
    )
  );
  assert.equal(err.diagnostics[0]?.code, 'fetch.artifact_failed');
  assert.equal(
    err.diagnostics.some(diagnostic => diagnostic.code === 'fetch.artifact_offline_cache'),
    true
  );
});

test('a mismatched cache occupant fails loudly and is never deleted', async () => {
  const archive = gzipSync(tarArchive({ 'index.js': { content: 'export {}\n' } }));
  const server = await serveOnce(archive);
  try {
    const expected = makeTree('cache-occupant-expected', { 'index.js': 'export {}\n' });
    const cacheRoot = tmpDir('bro-artifact-cache-occupied-');
    const canonical = join(cacheRoot, 'trees', expected.treeHash);
    mkdirSync(canonical, { recursive: true });
    writeFileSync(join(canonical, 'wrong.js'), 'corrupt\n', 'utf8');
    const plugin = pluginFor(expected.treeHash, { type: 'tarball', url: server.url });
    const err = await asyncError(() =>
      materializeRegistryArtifact(plugin, { artifactCacheRoot: cacheRoot, timeoutMs: 5000 })
    );
    assert.equal(firstDiagnostic(err).code, 'fetch.artifact_cache_failed');
    assert.equal(existsSync(join(canonical, 'wrong.js')), true);
  } finally {
    await server.close();
  }
});

test('cache root filesystem failure is structured before transport access', async () => {
  const root = tmpDir('bro-artifact-cache-file-root-');
  const fileRoot = join(root, 'cache');
  writeFileSync(fileRoot, 'not a directory\n', 'utf8');
  const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: 'http://127.0.0.1/never.tgz' });
  const err = await asyncError(() =>
    materializeRegistryArtifact(plugin, { artifactCacheRoot: fileRoot, timeoutMs: 5000 })
  );
  const diagnostic = firstDiagnostic(err);
  assert.equal(diagnostic.code, 'fetch.artifact_cache_failed');
  assert.equal(diagnostic.details?.cachePath, fileRoot);
});

test('a malformed artifact hash pin fails before transport access', async () => {
  const plugin = pluginFor('ABC123', { type: 'tarball', url: 'https://example.com/a.tgz' });
  const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
  assert.equal(firstDiagnostic(err).code, 'fetch.hash_invalid');
  assert.equal(firstDiagnostic(err).details?.treeHash, 'ABC123');
});

test('a registry origin without artifact transport facts fails before network access', async () => {
  const plugin = pluginFor('0'.repeat(64), { type: 'tarball', url: 'https://example.com/a.tgz' });
  const origin = plugin.origin;
  assert.equal(origin.type, 'registry');
  if (origin.type === 'registry') delete origin.artifact;
  const err = await asyncError(() => materializeRegistryArtifact(plugin, fetchOptions()));
  assert.equal(firstDiagnostic(err).code, 'fetch.artifact_unspecified');
  assert.equal(firstDiagnostic(err).plugin, plugin.ref);
});
