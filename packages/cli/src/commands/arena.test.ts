import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { CommandError, hashPluginTree } from '@broject/core';
import { runArenaCommand } from './arena.ts';

let runnerServer: Server | undefined;
let runnerServerRoot = '';
let runnerArtifactRef: { type: 'tarball'; url: string; sha256: string } | undefined;

function runnerTarball(root: string): { tarball: string; sha256: string } {
  const source = join(root, 'runner-source');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'payload.txt'), 'cli runner');
  const tarball = join(root, 'runner.tgz');
  execFileSync('tar', ['--format=ustar', '-czf', tarball, '-C', source, '.']);
  return { tarball, sha256: hashPluginTree(source).treeHash };
}

async function startRunnerServer(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-cli-artifact-'));
  const artifact = runnerTarball(root);
  const bytes = readFileSync(artifact.tarball);
  const server = createServer((request, response) => {
    if (request.url !== '/runner.tgz') {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.statusCode = 200;
    response.end(bytes);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new TypeError('missing TCP port');
  runnerServer = server;
  runnerServerRoot = root;
  runnerArtifactRef = {
    type: 'tarball',
    url: `http://127.0.0.1:${address.port}/runner.tgz`,
    sha256: artifact.sha256,
  };
}

async function stopRunnerServer(): Promise<void> {
  const server = runnerServer;
  runnerServer = undefined;
  if (server !== undefined) {
    await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
  }
  if (runnerServerRoot !== '') rmSync(runnerServerRoot, { recursive: true, force: true });
  runnerServerRoot = '';
}

function cliRunnerRef(): { type: 'tarball'; url: string; sha256: string } {
  if (runnerArtifactRef === undefined) throw new TypeError('runner artifact is not serving');
  return runnerArtifactRef;
}

before(startRunnerServer);
after(stopRunnerServer);

function treeRef(
  root: string,
  name: string,
  bytes: string
): { type: 'path'; path: string; sha256: string } {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'content'), bytes);
  return { type: 'path', path, sha256: hashPluginTree(path).treeHash };
}

function writeArenaConfig(root: string): string {
  const input = join(root, 'input');
  const ref = (name: string) => treeRef(input, name, `cli-${name}`);
  const config = {
    schemaVersion: 1,
    seed: 'cli-surface-seed',
    runner: { version: 'cli-runner-v1', artifact: cliRunnerRef() },
    corpus: { id: 'cli-corpus', artifact: ref('corpus') },
    agentEnvironments: [
      {
        id: 'cli-env',
        adapterKind: 'cli-local',
        adapterImplementation: 'cli-adapter-v1',
        modelPin: 'cli-model-v1',
        adapter: ref('adapter'),
      },
    ],
    treatments: [
      { arm: 'bare', artifact: null },
      { arm: 'core-only', artifact: ref('core') },
      { arm: 'plugin-under-test', artifact: ref('plugin') },
    ],
    verifiers: [{ id: 'cli-verifier', artifact: ref('verifier') }],
    hostImage: 'cli-host@sha256:test',
    processToolchain: { entries: [{ name: 'tool', version: '1.0.0', path: 'bin/tool' }] },
    networkPolicy: { mode: 'offline', enforcement: 'cli-test', allowlist: [] },
    environmentClass: 'cli-test',
    timeoutMs: 30_000,
    repetitionsPerCell: 3,
    stopCondition: 'planned-attempts-complete',
    analysisPlan: {
      primaryMetric: 'outcome',
      grouping: ['taskId', 'arm'],
      exclusions: [],
      minimumValidRuns: 3,
    },
  };
  const path = join(root, 'experiment.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

function terminalLedger(runId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId,
    cellId: 'cli-cell',
    arm: 'bare',
    repeat: 1,
    adapterEnvironment: 'cli-env',
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:01:00Z',
    artifactRefs: { runner: 'sha256:cli-fixture' },
    terminalClass: 'completed',
  };
}

async function withArenaFixture<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-cli-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

async function captureStdout(fn: () => Promise<void>): Promise<string[]> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (value?: unknown) => {
    lines.push(String(value));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

test('arena surface rejects malformed invocations as usage errors', async () => {
  for (const argv of [
    ['unknown'],
    ['setup'],
    ['export', 'arena-0123456789abcdef'],
    ['abort', 'run-a'],
    ['setup', 'config.json', '--unknown'],
    ['setup', 'config.json', '--reason', 'wrong-command'],
  ]) {
    await assert.rejects(
      () => runArenaCommand(argv),
      (error: unknown) => error instanceof CommandError && error.code === 2
    );
  }
});

test('arena setup/run/export/abort exercise the frozen control surface', async () => {
  await withArenaFixture(async root => {
    const config = writeArenaConfig(root);
    const experiments = join(root, 'experiments');
    const setupLines = await withHome(join(root, 'home'), () =>
      captureStdout(() => runArenaCommand(['setup', config, '--root', experiments, '--json']))
    );
    const setup = JSON.parse(setupLines.join('\n')) as {
      experimentId: string;
      path: string;
      materialized: boolean;
    };
    assert.equal(setup.materialized, true);
    assert.equal(setup.experimentId.startsWith('arena-'), true);

    await assert.rejects(
      () => runArenaCommand(['run', setup.experimentId, '--root', experiments]),
      /No measurement rows were fabricated/
    );

    const runRoot = join(setup.path, 'runs', 'run-cli');
    mkdirSync(join(runRoot, 'sidecars'), { recursive: true });
    writeFileSync(join(runRoot, 'ledger.json'), JSON.stringify(terminalLedger('run-cli')));
    writeFileSync(join(runRoot, 'sidecars', 'artifact.txt'), 'sidecar\n');
    const output = join(root, 'rows.jsonl');
    const exportLines = await captureStdout(() =>
      runArenaCommand(['export', setup.experimentId, output, '--root', experiments])
    );
    assert.equal(exportLines.at(0), 'exported rows: 1');
    assert.equal(readFileSync(output, 'utf8').includes('"runId":"run-cli"'), true);

    mkdirSync(join(setup.path, 'runs', 'run-stop'), { recursive: true });
    const abortLines = await captureStdout(() =>
      runArenaCommand(['abort', 'run-stop', '--reason', 'operator stop', '--root', experiments])
    );
    assert.equal(abortLines.at(0), 'run: run-stop');
    assert.equal(
      readFileSync(
        join(setup.path, 'runs', 'run-stop', 'sidecars', 'control', 'abort.json'),
        'utf8'
      ).includes('operator stop'),
      true
    );
  });
});
