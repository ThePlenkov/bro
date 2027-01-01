import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import {
  ARENA_AGENT_TIMEOUT_MS,
  arenaAgentSlot,
  arenaExperimentId,
  canonicalRfc8785Json,
  createArenaExperimentManifest,
  isArenaExperimentId,
  parseArenaExperimentConfig,
  parseArenaExperimentManifest,
  readArenaExperimentConfigFile,
  setupArenaExperiment,
  abortArenaRunById,
  exportArenaExperiment,
  validateSlotContract,
  verifyArenaExperimentBundle,
} from './index.ts';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { hashPluginTree } from './tree-manifest.ts';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let runnerServer: Server | undefined;
let runnerServerRoot = '';
let runnerArtifactRef: { type: 'tarball'; url: string; sha256: string } | undefined;

function makeRunnerTarball(input: { root: string }): { tarball: string; sha256: string } {
  const source = join(input.root, 'runner-source');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'payload.txt'), 'runner');
  const tarball = join(input.root, 'runner.tgz');
  execFileSync('tar', ['--format=ustar', '-czf', tarball, '-C', source, '.']);
  return { tarball, sha256: hashPluginTree(source).treeHash };
}

async function startRunnerArtifactServer(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-runner-artifact-'));
  const artifact = makeRunnerTarball({ root });
  const bytes = readFileSync(artifact.tarball);
  const server = createServer((request, response) => {
    if (request.url !== '/runner.tgz') {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.statusCode = 200;
    response.setHeader('content-type', 'application/gzip');
    response.end(bytes);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new TypeError('runner artifact server did not bind a TCP port');
  }
  runnerServer = server;
  runnerServerRoot = root;
  runnerArtifactRef = {
    type: 'tarball',
    url: `http://127.0.0.1:${address.port}/runner.tgz`,
    sha256: artifact.sha256,
  };
}

async function stopRunnerArtifactServer(): Promise<void> {
  const server = runnerServer;
  runnerServer = undefined;
  if (server !== undefined) {
    await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
  }
  if (runnerServerRoot !== '') rmSync(runnerServerRoot, { recursive: true, force: true });
  runnerServerRoot = '';
}

function runnerRef(): { type: 'tarball'; url: string; sha256: string } {
  if (runnerArtifactRef === undefined)
    throw new TypeError('runner artifact fixture is not serving');
  return runnerArtifactRef;
}

before(startRunnerArtifactServer);
after(stopRunnerArtifactServer);

function artifact(input: { root: string; name: string; text: string }): {
  type: 'path';
  path: string;
  sha256: string;
} {
  const path = join(input.root, input.name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'payload.txt'), input.text);
  return { type: 'path', path, sha256: hashPluginTree(path).treeHash };
}

function fixtureTreatments(input: { root: string }) {
  return [
    {
      arm: 'plugin-under-test',
      artifact: artifact({ root: input.root, name: 'treatment-plugin', text: 'plugin treatment' }),
    },
    { arm: 'bare', artifact: null },
    {
      arm: 'core-only',
      artifact: artifact({ root: input.root, name: 'treatment-core', text: 'core treatment' }),
    },
  ] as const;
}

function fixtureVerifiers(input: { root: string }) {
  return [
    {
      id: 'verifier-b',
      artifact: artifact({ root: input.root, name: 'verifier-b', text: 'verifier b' }),
    },
    {
      id: 'verifier-a',
      artifact: artifact({ root: input.root, name: 'verifier-a', text: 'verifier a' }),
    },
  ] as const;
}

function fixtureConfig(input: { root: string }) {
  const { root } = input;
  return {
    schemaVersion: 1,
    seed: 'fixture-seed',
    runner: { version: 'runner-v1', artifact: runnerRef() },
    corpus: { id: 'corpus-a', artifact: artifact({ root: root, name: 'corpus', text: 'corpus' }) },
    agentEnvironments: [
      {
        id: 'env-b',
        adapterKind: 'codex',
        adapterImplementation: 'codex-test-v1',
        modelPin: 'model-b',
        adapter: artifact({ root: root, name: 'adapter-b', text: 'adapter-b' }),
      },
      {
        id: 'env-a',
        adapterKind: 'local',
        adapterImplementation: 'local-test-v1',
        modelPin: 'model-a',
        adapter: artifact({ root: root, name: 'adapter-a', text: 'adapter-a' }),
      },
    ],
    treatments: fixtureTreatments({ root }),
    verifiers: fixtureVerifiers({ root }),
    hostImage: 'test-host-image@sha256:fixture',
    processToolchain: {
      entries: [{ name: 'node', version: '26.4.0', path: 'toolchain/node/bin' }],
    },
    networkPolicy: { mode: 'offline', enforcement: 'test-no-network', allowlist: [] },
    environmentClass: 'unit-test',
    timeoutMs: 60_000,
    repetitionsPerCell: 3,
    stopCondition: 'planned-attempts-complete',
    analysisPlan: {
      primaryMetric: 'outcome',
      grouping: ['taskId', 'arm'],
      exclusions: [],
      minimumValidRuns: 3,
    },
  } as const;
}

function terminalLedger(input: { runId: string; terminalClass?: string }): Record<string, unknown> {
  const terminalClass = input.terminalClass ?? 'completed';
  const { runId } = input;
  return {
    schemaVersion: 1,
    runId,
    cellId: 'cell-fixture',
    arm: 'bare',
    repeat: 1,
    adapterEnvironment: 'env-a',
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:01:00Z',
    artifactRefs: { runner: 'sha256:fixture' },
    terminalClass,
  };
}

function withTemp<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-manifest-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withTempAsync<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-manifest-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function fixtureHarness(input: { root: string }): Promise<{
  inputRoot: string;
  experiments: string;
  setup: (config: unknown) => ReturnType<typeof setupArenaExperiment>;
}> {
  const inputRoot = join(input.root, 'inputs');
  const experiments = join(input.root, 'experiments');
  const options = {
    root: experiments,
    baseDir: inputRoot,
    artifactFetch: { artifactCacheRoot: join(input.root, 'artifact-cache') },
  };
  return {
    inputRoot,
    experiments,
    setup: config => setupArenaExperiment(config, options),
  };
}

test('arena.agent slot is the exact BRO-70 command contract', () => {
  assert.deepEqual(arenaAgentSlot, {
    id: '@broject/arena.agent',
    semver: '1.0.0',
    shape: 'command',
    supportedModes: ['single'],
    timeoutMs: ARENA_AGENT_TIMEOUT_MS,
  });
  assert.deepEqual(validateSlotContract(arenaAgentSlot), []);
});

test('config validation accepts the frozen shape and applies frozen defaults', () => {
  withTemp(root => {
    const config = parseArenaExperimentConfig(fixtureConfig({ root: root }));
    assert.equal(config.randomization.algorithm, 'sha256-arm-order-v1');
    assert.deepEqual(config.retryRule, {
      automatic: false,
      maxCount: 0,
      retryableClasses: [],
      costAttribution: 'new-attempt',
    });
  });
});

test('config validation rejects missing arms, secret-like URLs, and ceiling timeouts', () => {
  withTemp(root => {
    const base = fixtureConfig({ root: root });
    const missingArm = { ...base, treatments: base.treatments.filter(row => row.arm !== 'bare') };
    assert.throws(() => parseArenaExperimentConfig(missingArm), /missing required arm bare/);

    const secretUrl = structuredClone(base) as Record<string, unknown>;
    const runner = secretUrl.runner as { artifact: Record<string, unknown> };
    runner.artifact = {
      type: 'tarball',
      url: 'https://artifacts.example.com/runner.tar.gz?token=opaque',
      sha256: (base.runner.artifact as { sha256: string }).sha256,
    };
    assert.throws(() => parseArenaExperimentConfig(secretUrl), /secret-like keys/);

    const localRunner = structuredClone(base) as { runner: { artifact: unknown } };
    localRunner.runner.artifact = artifact({
      root: root,
      name: 'local-runner',
      text: 'not a control-plane artifact',
    });
    assert.throws(() => parseArenaExperimentConfig(localRunner), /exact immutable tarball or git/);

    const mutableGit = structuredClone(base) as Record<string, unknown>;
    (mutableGit.runner as { artifact: Record<string, unknown> }).artifact = {
      type: 'git',
      url: 'https://example.com/runner.git',
      ref: 'main',
      sha256: (base.runner.artifact as { sha256: string }).sha256,
    };
    assert.throws(() => parseArenaExperimentConfig(mutableGit), /full lowercase commit SHA/);

    const manifest = structuredClone(
      createArenaExperimentManifest(parseArenaExperimentConfig(base))
    ) as { runner: { source?: unknown } };
    delete manifest.runner.source;
    assert.throws(() => parseArenaExperimentManifest(manifest), /exact immutable remote artifact/);

    const ceiling = { ...base, timeoutMs: ARENA_AGENT_TIMEOUT_MS };
    assert.throws(
      () => parseArenaExperimentConfig(ceiling),
      /shorter than the arena.agent ceiling/
    );
  });
});

test('manifest identity is deterministic across set ordering and machine-local paths', () => {
  withTemp(firstRoot => {
    withTemp(secondRoot => {
      const first = createArenaExperimentManifest(
        parseArenaExperimentConfig(fixtureConfig({ root: firstRoot }))
      );
      const secondConfig = fixtureConfig({ root: secondRoot });
      const reordered = {
        ...secondConfig,
        agentEnvironments: [...secondConfig.agentEnvironments].reverse(),
        treatments: [...secondConfig.treatments].reverse(),
        verifiers: [...secondConfig.verifiers].reverse(),
      };
      const second = createArenaExperimentManifest(parseArenaExperimentConfig(reordered));
      assert.deepEqual(second, first, 'machine-local paths and set ordering are not semantic');
      assert.equal(JSON.stringify(first).includes(firstRoot), false);
      assert.equal(isArenaExperimentId(arenaExperimentId(first)), true);
      assert.equal(arenaExperimentId(second), arenaExperimentId(first));
    });
  });
});

test('semantic id changes when a semantic input changes', () => {
  withTemp(root => {
    const config = parseArenaExperimentConfig(fixtureConfig({ root: root }));
    const manifest = createArenaExperimentManifest(config);
    const changed = createArenaExperimentManifest({ ...config, seed: 'other-seed' });
    assert.notEqual(arenaExperimentId(changed), arenaExperimentId(manifest));

    const changedArtifact = createArenaExperimentManifest({
      ...config,
      corpus: {
        ...config.corpus,
        artifact: artifact({ root: root, name: 'corpus-changed', text: 'changed corpus' }),
      },
    });
    assert.notEqual(arenaExperimentId(changedArtifact), arenaExperimentId(manifest));
  });
});

function writeOrderedTerminalRuns(input: { experimentPath: string }): void {
  for (const runId of ['run-b', 'run-a']) {
    const runRoot = join(input.experimentPath, 'runs', runId);
    mkdirSync(join(runRoot, 'sidecars'), { recursive: true });
    writeFileSync(
      join(runRoot, 'ledger.json'),
      JSON.stringify({ ...terminalLedger({ runId }), payload: runId })
    );
    writeFileSync(join(runRoot, 'sidecars', 'events.jsonl'), `event for ${runId}\n`);
  }
}

function exportRows(input: {
  experimentId: string;
  outputPath: string;
  experiments: string;
}): ReturnType<typeof exportArenaExperiment> {
  return exportArenaExperiment({
    experimentId: input.experimentId,
    outputPath: input.outputPath,
    root: input.experiments,
  });
}

function writeLedger(input: { experimentPath: string; runId: string; row: unknown }): void {
  writeFileSync(
    join(input.experimentPath, 'runs', input.runId, 'ledger.json'),
    JSON.stringify(input.row)
  );
}

test('RFC 8785 serialization is exact and deterministic', () => {
  assert.equal(
    canonicalRfc8785Json({ b: [true, null], a: { z: 1, y: 'x' } }),
    '{"a":{"y":"x","z":1},"b":[true,null]}'
  );
  assert.equal(canonicalRfc8785Json({ n: 1e30 }), '{"n":1e+30}');
});

test('setup materializes an immutable verified bundle and is idempotent', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const config = fixtureConfig({ root: inputRoot });
    const result = await setup(config);
    assert.equal(result.materialized, true);
    assert.equal(isArenaExperimentId(result.experimentId), true);
    assert.deepEqual(verifyArenaExperimentBundle(result.path).manifest, result.manifest);
    assert.equal(
      readFileSync(join(result.path, 'inputs', 'runner', 'payload.txt'), 'utf8'),
      'runner'
    );
    assert.equal(
      readFileSync(join(result.path, 'inputs', 'treatments', 'core-only', 'payload.txt'), 'utf8'),
      'core treatment'
    );
    assert.equal(existsSync(join(result.path, 'runs')), true);

    const second = await setup(config);
    assert.equal(second.materialized, false);
    assert.equal(second.experimentId, result.experimentId);

    const changed = await setup({ ...config, seed: 'another-seed' });
    assert.notEqual(changed.experimentId, result.experimentId);

    const manifestPath = join(result.path, 'manifest.json');
    const canonical = readFileSync(manifestPath);
    writeFileSync(manifestPath, `${canonical.toString('utf8')}\n`);
    assert.throws(() => verifyArenaExperimentBundle(result.path), /exact canonical JCS bytes/);
    writeFileSync(manifestPath, canonical);

    writeFileSync(join(result.path, 'inputs', 'runner', 'payload.txt'), 'tampered');
    assert.throws(
      () => verifyArenaExperimentBundle(result.path),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'arena.integrity_mismatch'
    );
  });
});

test('export emits byte-ordered rows and sidecars deterministically', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    writeOrderedTerminalRuns({ experimentPath: result.path });
    const outputPath = join(root, 'arena-export.jsonl');
    const exported = exportRows({ experimentId: result.experimentId, outputPath, experiments });
    assert.equal(exported.rowCount, 2);
    assert.equal(exported.sidecarFileCount, 2);
    const lines = readFileSync(outputPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.includes('"runId":"run-a"'), true);
    assert.equal(lines[1]?.includes('"runId":"run-b"'), true);
    assert.equal(
      readFileSync(join(exported.sidecarRoot, 'run-a', 'events.jsonl'), 'utf8'),
      'event for run-a\n'
    );
    const again = exportRows({ experimentId: result.experimentId, outputPath, experiments });
    assert.equal(again.rowCount, 2);
    assert.equal(readFileSync(outputPath, 'utf8'), `${lines.join('\n')}\n`);
  });
});

test('export rejects bundle mutation paths and foreign output instead of rewriting either', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    writeOrderedTerminalRuns({ experimentPath: result.path });
    const outputPath = join(root, 'arena-export.jsonl');
    exportRows({ experimentId: result.experimentId, outputPath, experiments });
    symlinkSync(result.path, join(root, 'link-to-bundle'), 'dir');
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'link-to-bundle', 'export.jsonl'),
          experiments,
        }),
      /must not mutate its experiment bundle/
    );
    writeFileSync(outputPath, 'operator-owned output\n');
    assert.throws(
      () => exportRows({ experimentId: result.experimentId, outputPath, experiments }),
      /refusing to replace operator content/
    );
  });
});

test('export rejects a malformed terminal ledger rather than laundering it as evidence', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    writeOrderedTerminalRuns({ experimentPath: result.path });
    writeLedger({
      experimentPath: result.path,
      runId: 'run-a',
      row: terminalLedger({ runId: 'run-a', terminalClass: 'invented' }),
    });
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'bad-export.jsonl'),
          experiments,
        }),
      /schema v1 validation/
    );
  });
});

test('abort records an append-only exported marker and rejects corrupt markers', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    mkdirSync(join(result.path, 'runs', 'run-c'), { recursive: true });
    const aborted = abortArenaRunById({
      runId: 'run-c',
      reason: 'operator intervention',
      root: experiments,
      now: () => new Date('2027-01-01T00:00:00.000Z'),
    });
    assert.equal(aborted.alreadyAborted, false);
    assert.equal(readFileSync(aborted.path, 'utf8').includes('"terminalClass": "aborted"'), true);
    const again = abortArenaRunById({
      runId: 'run-c',
      reason: 'operator intervention',
      root: experiments,
      now: () => new Date('2027-01-01T00:00:01.000Z'),
    });
    assert.equal(again.alreadyAborted, true);
    const abortExport = exportRows({
      experimentId: result.experimentId,
      outputPath: join(root, 'abort-export.jsonl'),
      experiments,
    });
    assert.equal(abortExport.rowCount, 0);
    assert.equal(
      readFileSync(
        join(abortExport.sidecarRoot, 'run-c', 'control', 'abort.json'),
        'utf8'
      ).includes('operator intervention'),
      true
    );
    writeFileSync(aborted.path, '{not json');
    assert.throws(
      () => abortArenaRunById({ runId: 'run-c', reason: 'repeat', root: experiments }),
      /abort marker is malformed/
    );
  });
});

test('abort accepts in-progress ledgers and never overrides terminal rows', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    mkdirSync(join(result.path, 'runs', 'run-live'), { recursive: true });
    writeLedger({
      experimentPath: result.path,
      runId: 'run-live',
      row: { schemaVersion: 1, runId: 'run-live' },
    });
    const liveAbort = abortArenaRunById({
      runId: 'run-live',
      reason: 'stop the in-flight attempt',
      root: experiments,
    });
    assert.equal(liveAbort.alreadyAborted, false);
    mkdirSync(join(result.path, 'runs', 'run-d'), { recursive: true });
    writeLedger({
      experimentPath: result.path,
      runId: 'run-d',
      row: terminalLedger({ runId: 'run-d' }),
    });
    assert.throws(
      () => abortArenaRunById({ runId: 'run-d', reason: 'too late', root: experiments }),
      /already reached a terminal class/
    );
  });
});

test('export rejects symlinked sidecar roots rather than copying outside content', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    const runRoot = join(result.path, 'runs', 'run-link');
    mkdirSync(runRoot, { recursive: true });
    writeLedger({
      experimentPath: result.path,
      runId: 'run-link',
      row: terminalLedger({ runId: 'run-link' }),
    });
    const outside = join(root, 'outside-sidecars');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'events.jsonl'), 'outside\n');
    symlinkSync(outside, join(runRoot, 'sidecars'), 'dir');
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'linked-export.jsonl'),
          experiments,
        }),
      /never a symlink or file/
    );
  });
});

test('export rejects malformed run root names even when no ledger exists', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    mkdirSync(join(result.path, 'runs', 'RUN-UPPER'), { recursive: true });
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'bad-run-export.jsonl'),
          experiments,
        }),
      /not a valid run id/
    );
  });
});

test('abort refuses symlinked control ancestry instead of writing outside the run', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    const runRoot = join(result.path, 'runs', 'run-control-link');
    mkdirSync(runRoot, { recursive: true });
    const outside = join(root, 'abort-outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(runRoot, 'sidecars'), 'dir');
    assert.throws(
      () => abortArenaRunById({ runId: 'run-control-link', reason: 'stop', root: experiments }),
      /not a real contained directory/
    );
    assert.equal(existsSync(join(outside, 'control', 'abort.json')), false);
  });
});

test('setup reports an unmeasurable local input as an integrity failure', async () => {
  await withTempAsync(async root => {
    const { inputRoot, setup } = await fixtureHarness({ root });
    const base = fixtureConfig({ root: inputRoot });
    const missing = structuredClone(base) as { corpus: { artifact: { path: string } } };
    missing.corpus.artifact.path = join(inputRoot, 'missing-corpus');
    await assert.rejects(
      () => setup(missing),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: unknown }).code === 'arena.integrity_mismatch' &&
        (error as Error).message.includes('cannot be measured')
    );
  });
});

test('setup refuses recursive local inputs instead of hashing its own staging tree', async () => {
  await withTempAsync(async root => {
    const inputRoot = join(root, 'inputs');
    const experiments = join(root, 'experiments');
    mkdirSync(experiments, { recursive: true });
    const config = fixtureConfig({ root: inputRoot });
    const recursive = {
      ...config,
      corpus: {
        ...config.corpus,
        artifact: {
          type: 'path',
          path: experiments,
          sha256: hashPluginTree(experiments).treeHash,
        },
      },
    };
    await assert.rejects(
      () =>
        setupArenaExperiment(recursive, {
          root: experiments,
          baseDir: inputRoot,
          artifactFetch: { artifactCacheRoot: join(root, 'artifact-cache') },
        }),
      /recursive inputs cannot freeze/
    );
  });
});

test('experiment config files are bounded before JSON decoding', () => {
  withTemp(root => {
    const path = join(root, 'too-large.json');
    writeFileSync(path, ` ${' '.repeat(1024 * 1024)}`);
    assert.throws(() => readArenaExperimentConfigFile(path), /must not exceed/);
  });
});
