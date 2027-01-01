import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import test, { after, before } from 'node:test';
import {
  ARENA_AGENT_TIMEOUT_MS,
  type ArenaExperimentConfig,
  ArenaManifestError,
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
  arenaExportLockPath,
  exportArenaExperiment,
  validateSlotContract,
  verifyArenaExperimentBundle,
} from './index.ts';
import { createServer, type Server } from 'node:http';
import { LockTimeout } from './filelock.ts';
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

// gzip-compressed POSIX ustar archive containing exactly `payload.txt` with
// `arena-runner-fixture\n`; committed as data so tests need no host tar binary.
const RUNNER_TARBALL_BASE64 =
  'H4sIAAAAAAACAytIrMzJT0zRK6koYaAVMDAwMDAzMcEqDgZGpmjipmamJgwKBgx0AKXFJYlFDAZ0sWsQgsSi1LxE3aLSvLzUIt20zIqS0qJULoZRMApGwSgYBcMdAAAHwjG5AAgAAA==';

function runnerTreeHash(root: string): string {
  const source = join(root, 'runner-source');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'payload.txt'), 'arena-runner-fixture\n');
  return hashPluginTree(source).treeHash;
}

async function startRunnerArtifactServer(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-runner-artifact-'));
  const treeHash = runnerTreeHash(root);
  const bytes = Buffer.from(RUNNER_TARBALL_BASE64, 'base64');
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
    sha256: treeHash,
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

type FixtureConfig = ReturnType<typeof fixtureConfig>;
type MutableArenaExperimentConfig = Omit<ArenaExperimentConfig, 'randomization' | 'retryRule'> &
  Partial<Pick<ArenaExperimentConfig, 'randomization' | 'retryRule'>>;

function mutateFixtureConfig(
  base: FixtureConfig,
  fn: (config: MutableArenaExperimentConfig) => void
): MutableArenaExperimentConfig {
  const config = structuredClone(base) as unknown as MutableArenaExperimentConfig;
  fn(config);
  return config;
}

function identityNetworkRows(base: FixtureConfig): {
  path: string;
  message: RegExp;
  config: MutableArenaExperimentConfig;
}[] {
  return [
    {
      path: 'agentEnvironments',
      message: /duplicate environment id/,
      config: mutateFixtureConfig(base, config => {
        config.agentEnvironments.push({ ...config.agentEnvironments[0] });
      }),
    },
    {
      path: 'verifiers',
      message: /duplicate verifier id/,
      config: mutateFixtureConfig(base, config => {
        config.verifiers.push({ ...config.verifiers[0] });
      }),
    },
    {
      path: 'processToolchain.entries',
      message: /duplicate toolchain entry/,
      config: mutateFixtureConfig(base, config => {
        config.processToolchain.entries.push({ ...config.processToolchain.entries[0] });
      }),
    },
    {
      path: 'networkPolicy.allowlist',
      message: /requires at least one frozen host/,
      config: mutateFixtureConfig(base, config => {
        config.networkPolicy = { mode: 'allowlist', enforcement: 'test-proxy', allowlist: [] };
      }),
    },
    {
      path: 'networkPolicy.allowlist',
      message: /must be empty unless mode is allowlist/,
      config: mutateFixtureConfig(base, config => {
        config.networkPolicy.allowlist = ['artifacts.example.com'];
      }),
    },
  ];
}

function repetitionRows(base: FixtureConfig): {
  path: string;
  message: RegExp;
  config: MutableArenaExperimentConfig;
}[] {
  return [
    {
      path: 'repetitionsPerCell',
      message: /repetitionsPerCell/,
      config: mutateFixtureConfig(base, config => {
        config.repetitionsPerCell = 2;
      }),
    },
    {
      path: 'analysisPlan.minimumValidRuns',
      message: /must not exceed repetitionsPerCell/,
      config: mutateFixtureConfig(base, config => {
        config.analysisPlan.minimumValidRuns = config.repetitionsPerCell + 1;
      }),
    },
    {
      path: 'retryRule.maxCount',
      message: /must be zero when automatic retry is off/,
      config: mutateFixtureConfig(base, config => {
        config.retryRule = {
          automatic: false,
          maxCount: 1,
          retryableClasses: [],
          costAttribution: 'new-attempt',
        };
      }),
    },
    {
      path: 'retryRule.retryableClasses',
      message: /automatic retry requires frozen retryable classes/,
      config: mutateFixtureConfig(base, config => {
        config.retryRule = {
          automatic: true,
          maxCount: 1,
          retryableClasses: [],
          costAttribution: 'new-attempt',
        };
      }),
    },
    {
      path: 'retryRule.retryableClasses',
      message: /duplicate retryable class/,
      config: mutateFixtureConfig(base, config => {
        config.retryRule = {
          automatic: true,
          maxCount: 1,
          retryableClasses: ['infrastructure_error', 'infrastructure_error'],
          costAttribution: 'new-attempt',
        };
      }),
    },
  ];
}

function terminalLedger(input: { runId: string; terminalClass?: string }): Record<string, unknown> {
  const terminalClass = input.terminalClass ?? 'completed';
  const grounding =
    terminalClass === 'completed'
      ? 'verification'
      : terminalClass === 'timeout'
        ? 'protocol-timeout'
        : 'none';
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
    ...(terminalClass === 'completed' ? { outcome: 'pass' } : {}),
    ...(terminalClass === 'timeout' ? { outcome: 'fail' } : {}),
    verificationGrounded: grounding === 'verification',
    grounding,
  };
}

const TERMINAL_INVARIANT_ROWS = [
  {
    name: 'completed-without-verified-outcome',
    row: (({ outcome: _outcome, ...rest }) => rest)(terminalLedger({ runId: 'run-a' })),
    message: /completed requires the exact verification- or judge-produced outcome/,
  },
  {
    name: 'completed-with-null-outcome',
    row: { ...terminalLedger({ runId: 'run-a' }), outcome: null },
    message: /completed requires the exact verification- or judge-produced outcome/,
  },
  {
    name: 'timeout-pass',
    row: { ...terminalLedger({ runId: 'run-a', terminalClass: 'timeout' }), outcome: 'pass' },
    message: /timeout must be scored fail without verification/,
  },
  {
    name: 'infrastructure-with-outcome',
    row: {
      ...terminalLedger({ runId: 'run-a', terminalClass: 'infrastructure_error' }),
      outcome: 'fail',
    },
    message: /invalid noncompletions and cannot carry an outcome/,
  },
  {
    name: 'judge-laundered-as-verification',
    row: { ...terminalLedger({ runId: 'run-a' }), grounding: 'judge' },
    message: /verificationGrounded must be true exactly when grounding is verification/,
  },
  {
    name: 'missing-grounding-provenance',
    row: (({ grounding: _grounding, ...rest }) => rest)(terminalLedger({ runId: 'run-a' })),
    message: /terminal rows require exact grounding provenance/,
  },
];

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

function assertConfigInvalid(input: { config: unknown; path: string; message: RegExp }): void {
  assert.throws(
    () => parseArenaExperimentConfig(input.config),
    (error: unknown) => {
      if (!(error instanceof ArenaManifestError)) return false;
      assert.equal(error.code, 'arena.config_invalid');
      assert.equal(
        error.issues.some(row => row.path === input.path),
        true
      );
      assert.match(error.message, input.message);
      return true;
    }
  );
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
    config.retryRule.retryableClasses.push('completed');
    const reparsed = parseArenaExperimentConfig(fixtureConfig({ root: root }));
    assert.deepEqual(reparsed.retryRule.retryableClasses, []);
  });
});

test('config validation rejects missing arms and unsafe artifact transports', () => {
  withTemp(root => {
    const base = fixtureConfig({ root: root });
    const missingArm = { ...base, treatments: base.treatments.filter(row => row.arm !== 'bare') };
    assertConfigInvalid({
      config: missingArm,
      path: 'treatments',
      message: /missing required arm bare/,
    });

    const secretUrl = structuredClone(base) as Record<string, unknown>;
    const runner = secretUrl.runner as { artifact: Record<string, unknown> };
    runner.artifact = {
      type: 'tarball',
      url: 'https://artifacts.example.com/runner.tar.gz?token=opaque',
      sha256: (base.runner.artifact as { sha256: string }).sha256,
    };
    assertConfigInvalid({
      config: secretUrl,
      path: 'runner.artifact',
      message: /secret-like keys/,
    });

    const localRunner = structuredClone(base) as { runner: { artifact: unknown } };
    localRunner.runner.artifact = artifact({
      root: root,
      name: 'local-runner',
      text: 'not a control-plane artifact',
    });
    assertConfigInvalid({
      config: localRunner,
      path: 'runner.artifact',
      message: /exact immutable tarball or git/,
    });

    const mutableGit = structuredClone(base) as Record<string, unknown>;
    (mutableGit.runner as { artifact: Record<string, unknown> }).artifact = {
      type: 'git',
      url: 'https://example.com/runner.git',
      ref: 'main',
      sha256: (base.runner.artifact as { sha256: string }).sha256,
    };
    assertConfigInvalid({
      config: mutableGit,
      path: 'runner.artifact.ref',
      message: /full lowercase commit SHA/,
    });
  });
});

test('manifest and timeout validation pin structured rejection facts', () => {
  withTemp(root => {
    const base = fixtureConfig({ root: root });
    const manifest = structuredClone(
      createArenaExperimentManifest(parseArenaExperimentConfig(base))
    ) as { runner: { source?: unknown } };
    delete manifest.runner.source;
    assert.throws(
      () => parseArenaExperimentManifest(manifest),
      (error: unknown) =>
        error instanceof ArenaManifestError &&
        error.code === 'arena.manifest_invalid' &&
        error.message.includes('exact immutable remote artifact')
    );

    const duplicateTools = structuredClone(
      createArenaExperimentManifest(parseArenaExperimentConfig(base))
    );
    duplicateTools.processToolchain.entries.push({ ...duplicateTools.processToolchain.entries[0] });
    assert.throws(
      () => parseArenaExperimentManifest(duplicateTools),
      (error: unknown) =>
        error instanceof ArenaManifestError &&
        error.code === 'arena.manifest_invalid' &&
        error.issues.some(
          row =>
            row.path === 'processToolchain.entries' && row.message.includes('duplicate toolchain')
        )
    );

    const ceiling = { ...base, timeoutMs: ARENA_AGENT_TIMEOUT_MS };
    assertConfigInvalid({
      config: ceiling,
      path: 'timeoutMs',
      message: /shorter than the arena.agent ceiling/,
    });
  });
});

test('config validation covers identity, network, repetition, and git-pin boundaries', () => {
  withTemp(root => {
    const base = fixtureConfig({ root: root });
    for (const row of [...identityNetworkRows(base), ...repetitionRows(base)]) {
      assertConfigInvalid(row);
    }
    const validGit = mutateFixtureConfig(base, config => {
      config.runner.artifact = {
        type: 'git',
        url: 'https://example.com/runner.git',
        ref: 'a'.repeat(40),
        sha256: config.runner.artifact.sha256,
      };
    });
    assert.doesNotThrow(() => parseArenaExperimentConfig(validGit));
    const validRetry = mutateFixtureConfig(base, config => {
      config.retryRule = {
        automatic: true,
        maxCount: 1,
        retryableClasses: ['infrastructure_error'],
        costAttribution: 'new-attempt',
      };
    });
    assert.doesNotThrow(() => parseArenaExperimentConfig(validRetry));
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
  assert.throws(() => canonicalRfc8785Json('\ud800'), /well-formed Unicode/);
  assert.throws(() => canonicalRfc8785Json({ '\udc00': 1 }), /well-formed Unicode/);
});

test('setup materializes an immutable verified bundle and is idempotent', async () => {
  await withTempAsync(async root => {
    const { inputRoot, setup } = await fixtureHarness({ root });
    const config = fixtureConfig({ root: inputRoot });
    const result = await setup(config);
    assert.equal(result.materialized, true);
    assert.equal(isArenaExperimentId(result.experimentId), true);
    assert.deepEqual(verifyArenaExperimentBundle(result.path).manifest, result.manifest);
    assert.equal(
      readFileSync(join(result.path, 'inputs', 'runner', 'payload.txt'), 'utf8'),
      'arena-runner-fixture\n'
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
    const parsedRows = lines.map(line => JSON.parse(line) as { runId?: unknown });
    assert.equal(parsedRows[0]?.runId, 'run-a');
    assert.equal(parsedRows[1]?.runId, 'run-b');
    assert.equal(
      readFileSync(join(exported.sidecarRoot, 'run-a', 'events.jsonl'), 'utf8'),
      'event for run-a\n'
    );
    const again = exportRows({ experimentId: result.experimentId, outputPath, experiments });
    assert.equal(again.rowCount, 2);
    assert.equal(readFileSync(outputPath, 'utf8'), `${lines.join('\n')}\n`);
    writeFileSync(join(exported.sidecarRoot, 'run-a', 'operator-added.txt'), 'operator\n');
    assert.throws(
      () => exportRows({ experimentId: result.experimentId, outputPath, experiments }),
      /generated tree content changed/
    );
  });
});

/** Wait for the child's explicit readiness signal instead of a fixed delay
 *  — a slow `npx tsx` start must never race the assertion. */
async function awaitLockReady(child: ReturnType<typeof spawn>, readyPath: string): Promise<void> {
  const deadline = Date.now() + 30000;
  while (!existsSync(readyPath)) {
    if (Date.now() > deadline) throw new Error('child never signaled lock acquisition');
    if (child.exitCode !== null) {
      throw new Error(`child exited before signaling (code ${child.exitCode})`);
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  if (child.exitCode !== null) {
    throw new Error(`child exited after signaling (code ${child.exitCode}) — lock no longer held`);
  }
}

/** Kill the whole detached group — npx orphans its tsx grandchild on a
 *  plain kill, and a surviving holder would poison later tests. */
async function killChildGroup(child: ReturnType<typeof spawn>): Promise<void> {
  // A failed spawn yields no pid — and `-0` would signal OUR OWN process
  // group, killing the test runner. Group-kill only with a real pid.
  if (typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill();
    }
  } else {
    child.kill();
  }
  await new Promise(resolveExit => {
    if (child.exitCode !== null) return resolveExit(null);
    child.once('exit', resolveExit);
    setTimeout(resolveExit, 5000);
  });
}

test('export publication is serialized across processes by the output lock', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    writeOrderedTerminalRuns({ experimentPath: result.path });
    const outputPath = join(root, 'arena-export.jsonl');
    const lockPath = arenaExportLockPath(outputPath);
    const readyPath = join(root, 'arena-lock-ready');
    const script = join(root, 'hold-arena-lock.ts');
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs'\n` +
        `import { acquireFileLock } from ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), 'filelock.ts'))}\n` +
        `acquireFileLock(${JSON.stringify(lockPath)})\n` +
        `writeFileSync(${JSON.stringify(readyPath)}, 'held')\n` +
        `setTimeout(() => process.exit(0), 3000)\n`
    );
    const child = spawn('npx', ['tsx', script], { stdio: 'ignore', detached: true });
    try {
      await awaitLockReady(child, readyPath);
      assert.throws(
        () =>
          exportArenaExperiment({
            experimentId: result.experimentId,
            outputPath,
            root: experiments,
            lockWaitMs: 100,
          }),
        (error: unknown) => error instanceof LockTimeout
      );
    } finally {
      await killChildGroup(child);
    }
    const exported = exportRows({ experimentId: result.experimentId, outputPath, experiments });
    assert.equal(exported.rowCount, 2);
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
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(result.path, '..dot-prefix', 'rows.jsonl'),
          experiments,
        }),
      /must not mutate its experiment bundle/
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
    writeLedger({
      experimentPath: result.path,
      runId: 'run-a',
      row: { ...terminalLedger({ runId: 'run-a' }), brokerNote: '\ud800' },
    });
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'unicode-export.jsonl'),
          experiments,
        }),
      /not RFC 8785 serializable/
    );
    const linkedLedger = join(root, 'linked-ledger.json');
    writeFileSync(linkedLedger, JSON.stringify(terminalLedger({ runId: 'run-a' })));
    rmSync(join(result.path, 'runs', 'run-a', 'ledger.json'));
    symlinkSync(linkedLedger, join(result.path, 'runs', 'run-a', 'ledger.json'));
    assert.throws(
      () =>
        exportRows({
          experimentId: result.experimentId,
          outputPath: join(root, 'symlink-ledger-export.jsonl'),
          experiments,
        }),
      /not a real regular file/
    );
  });
});

function assertTerminalLedgerExportsOnce(input: {
  experimentPath: string;
  experimentId: string;
  experiments: string;
  root: string;
  row: unknown;
  outputName: string;
}): void {
  writeLedger({ experimentPath: input.experimentPath, runId: 'run-a', row: input.row });
  assert.equal(
    exportRows({
      experimentId: input.experimentId,
      outputPath: join(input.root, input.outputName),
      experiments: input.experiments,
    }).rowCount,
    1
  );
}

test('export enforces the terminal-class outcome invariant instead of laundering self-report', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    mkdirSync(join(result.path, 'runs', 'run-a'), { recursive: true });
    for (const [index, row] of TERMINAL_INVARIANT_ROWS.entries()) {
      writeLedger({ experimentPath: result.path, runId: 'run-a', row: row.row });
      assert.throws(
        () =>
          exportRows({
            experimentId: result.experimentId,
            outputPath: join(root, `outcome-${index}.jsonl`),
            experiments,
          }),
        row.message,
        row.name
      );
    }

    assertTerminalLedgerExportsOnce({
      experimentPath: result.path,
      experimentId: result.experimentId,
      experiments,
      root,
      row: {
        ...terminalLedger({ runId: 'run-a' }),
        grounding: 'judge',
        verificationGrounded: false,
      },
      outputName: 'outcome-valid-judge.jsonl',
    });

    assertTerminalLedgerExportsOnce({
      experimentPath: result.path,
      experimentId: result.experimentId,
      experiments,
      root,
      row: {
        ...terminalLedger({ runId: 'run-a', terminalClass: 'infrastructure_error' }),
        outcome: null,
      },
      outputName: 'outcome-null-noncompletion.jsonl',
    });
  });
});

function assertCorruptMarkerRefusal(input: {
  markerPath: string;
  runId: string;
  experiments: string;
}): void {
  writeFileSync(input.markerPath, '{not json');
  assert.throws(
    () => abortArenaRunById({ runId: input.runId, reason: 'repeat', root: input.experiments }),
    /abort marker is malformed/
  );
}

function assertOversizedAbortRefusal(input: {
  experimentPath: string;
  runId: string;
  experiments: string;
}): void {
  mkdirSync(join(input.experimentPath, 'runs', input.runId), { recursive: true });
  assert.throws(
    () =>
      abortArenaRunById({
        runId: input.runId,
        reason: 'x'.repeat(64 * 1024),
        root: input.experiments,
      }),
    /exceeds its byte bound/
  );
}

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
    const emptyAgain = exportRows({
      experimentId: result.experimentId,
      outputPath: join(root, 'abort-export.jsonl'),
      experiments,
    });
    assert.equal(emptyAgain.rowCount, 0);
    assert.equal(
      readFileSync(
        join(abortExport.sidecarRoot, 'run-c', 'control', 'abort.json'),
        'utf8'
      ).includes('operator intervention'),
      true
    );
    assertCorruptMarkerRefusal({ markerPath: aborted.path, runId: 'run-c', experiments });
    assertOversizedAbortRefusal({
      experimentPath: result.path,
      runId: 'run-oversized-reason',
      experiments,
    });
  });
});

function assertNonStringTerminalRefusal(input: {
  experimentPath: string;
  runId: string;
  experiments: string;
}): void {
  writeLedger({
    experimentPath: input.experimentPath,
    runId: input.runId,
    row: { schemaVersion: 1, runId: input.runId, terminalClass: 1 },
  });
  assert.throws(
    () => abortArenaRunById({ runId: input.runId, reason: 'stop', root: input.experiments }),
    /no valid terminal class/
  );
}

function assertSymlinkedLedgerRefusal(input: {
  experimentPath: string;
  root: string;
  runId: string;
  experiments: string;
}): void {
  const runRoot = join(input.experimentPath, 'runs', input.runId);
  mkdirSync(runRoot, { recursive: true });
  const outsideLedger = join(input.root, `${input.runId}-outside.json`);
  writeFileSync(outsideLedger, JSON.stringify(terminalLedger({ runId: input.runId })));
  symlinkSync(outsideLedger, join(runRoot, 'ledger.json'));
  assert.throws(
    () => abortArenaRunById({ runId: input.runId, reason: 'stop', root: input.experiments }),
    /not a real regular file/
  );
}

test('abort accepts in-progress ledgers and never overrides terminal rows', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    mkdirSync(join(result.path, 'runs', 'run-live'), { recursive: true });
    assertNonStringTerminalRefusal({
      experimentPath: result.path,
      runId: 'run-live',
      experiments,
    });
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
    const exported = exportRows({
      experimentId: result.experimentId,
      outputPath: join(root, 'mixed-export.jsonl'),
      experiments,
    });
    assert.equal(exported.rowCount, 1);
    assert.equal(exported.incompleteRunCount, 1);
    assert.equal(existsSync(join(exported.sidecarRoot, 'run-live', 'control', 'abort.json')), true);

    assertSymlinkedLedgerRefusal({
      experimentPath: result.path,
      root,
      runId: 'run-ledger-link',
      experiments,
    });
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

test('abort by run id refuses a symlinked run root instead of following it outside', async () => {
  await withTempAsync(async root => {
    const { inputRoot, experiments, setup } = await fixtureHarness({ root });
    const result = await setup(fixtureConfig({ root: inputRoot }));
    const outside = join(root, 'linked-run-root');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(result.path, 'runs', 'run-root-link'), 'dir');
    assert.throws(
      () => abortArenaRunById({ runId: 'run-root-link', reason: 'stop', root: experiments }),
      /run root is not a real contained directory/
    );
    assert.equal(existsSync(join(outside, 'sidecars', 'control', 'abort.json')), false);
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
