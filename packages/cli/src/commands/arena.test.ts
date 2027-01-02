import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { ArenaBundleError, CommandError, hashPluginTree } from '@broject/core';
import { runArenaCommand } from './arena.ts';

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

async function startRunnerServer(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-cli-artifact-'));
  const treeHash = runnerTreeHash(root);
  const bytes = Buffer.from(RUNNER_TARBALL_BASE64, 'base64');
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
    server.listen(0, '127.0.0.1', () => {
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new TypeError('missing TCP port');
  runnerServer = server;
  runnerServerRoot = root;
  runnerArtifactRef = {
    type: 'tarball',
    url: `http://127.0.0.1:${address.port}/runner.tgz`,
    sha256: treeHash,
  };
}

async function stopRunnerServer(): Promise<void> {
  const server = runnerServer;
  runnerServer = undefined;
  if (server !== undefined) {
    await new Promise<void>(resolvePromise => {
      server.close(() => {
        resolvePromise();
      });
    });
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

function treeRef(input: { root: string; name: string; bytes: string }): {
  type: 'path';
  path: string;
  sha256: string;
} {
  const path = join(input.root, input.name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'content'), input.bytes);
  return { type: 'path', path, sha256: hashPluginTree(path).treeHash };
}

function cliGit(input: { args: string[]; cwd: string }): string {
  const executable =
    process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  return execFileSync(executable, input.args, {
    cwd: input.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeCliGitRepository(repository: string): string {
  mkdirSync(repository, { recursive: true });
  writeFileSync(join(repository, 'README'), 'cli fixture repository\n');
  cliGit({ args: ['init', '--initial-branch=main'], cwd: repository });
  cliGit({ args: ['add', '.'], cwd: repository });
  cliGit({
    args: [
      '-c',
      'user.name=Arena CLI Fixture',
      '-c',
      'user.email=arena-cli@example.invalid',
      'commit',
      '-m',
      'fixture',
    ],
    cwd: repository,
  });
  return cliGit({ args: ['rev-parse', 'HEAD'], cwd: repository });
}

function writeCliCorpus(artifactRoot: string): { type: 'path'; path: string; sha256: string } {
  const corpusPath = join(artifactRoot, 'corpus');
  const revision = writeCliGitRepository(join(corpusPath, 'repository'));
  mkdirSync(join(corpusPath, 'tasks', 'cli-task'), { recursive: true });
  writeFileSync(join(corpusPath, 'tasks', 'cli-task', 'prompt.md'), 'Repair the CLI fixture.\n');
  writeFileSync(join(corpusPath, 'tasks', 'cli-task', 'criteria.json'), '{"checks":[]}\n');
  writeFileSync(
    join(corpusPath, 'arena-corpus.json'),
    JSON.stringify({
      schemaVersion: 1,
      repository: 'repository',
      tasks: [
        {
          taskId: 'cli-task',
          revision,
          package: 'tasks/cli-task',
          verification: { mode: 'deterministic', verifierId: 'cli-verifier' },
        },
      ],
    })
  );
  return { type: 'path', path: corpusPath, sha256: hashPluginTree(corpusPath).treeHash };
}

function cliArenaConfig(input: {
  artifactRoot: string;
  corpusRef: { type: 'path'; path: string; sha256: string };
}): Record<string, unknown> {
  const ref = (artifact: { name: string }) =>
    treeRef({ root: input.artifactRoot, name: artifact.name, bytes: `cli-${artifact.name}` });
  return {
    schemaVersion: 1,
    seed: 'cli-surface-seed',
    runner: { version: 'cli-runner-v1', artifact: cliRunnerRef() },
    corpus: { id: 'cli-corpus', artifact: input.corpusRef },
    agentEnvironments: [
      {
        id: 'cli-env',
        adapterKind: 'cli-local',
        adapterImplementation: 'cli-adapter-v1',
        modelPin: 'cli-model-v1',
        adapter: ref({ name: 'adapter' }),
      },
    ],
    treatments: [
      { arm: 'bare', artifact: null },
      { arm: 'core-only', artifact: ref({ name: 'core' }) },
      { arm: 'plugin-under-test', artifact: ref({ name: 'plugin' }) },
    ],
    verifiers: [{ id: 'cli-verifier', artifact: ref({ name: 'verifier' }) }],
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
}

function writeArenaConfig(input: { root: string }): string {
  const artifactRoot = join(input.root, 'input');
  const config = cliArenaConfig({ artifactRoot, corpusRef: writeCliCorpus(artifactRoot) });
  const path = join(input.root, 'experiment.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return path;
}

function terminalLedger(input: { runId: string }): Record<string, unknown> {
  return {
    schemaVersion: 1,
    runId: input.runId,
    cellId: 'cli-cell',
    arm: 'bare',
    repeat: 1,
    adapterEnvironment: 'cli-env',
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:01:00Z',
    artifactRefs: { runner: 'sha256:cli-fixture' },
    terminalClass: 'completed',
    outcome: 'pass',
    verificationGrounded: true,
    grounding: 'verification',
  };
}

async function withArenaFixture<T>(fn: (input: { root: string }) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-cli-'));
  try {
    return await fn({ root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withHome<T>(input: { home: string; fn: () => Promise<T> }): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = input.home;
  try {
    return await input.fn();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

function writeTerminalRun(input: { runRoot: string; runId: string }): void {
  mkdirSync(join(input.runRoot, 'sidecars'), { recursive: true });
  writeFileSync(
    join(input.runRoot, 'ledger.json'),
    JSON.stringify(terminalLedger({ runId: input.runId }))
  );
  writeFileSync(join(input.runRoot, 'sidecars', 'artifact.txt'), 'sidecar\n');
}

function assertAbortMarker(input: {
  runRoot: string;
  experimentId: string;
  runId: string;
  reason: string;
}): void {
  const path = join(input.runRoot, 'sidecars', 'control', 'abort.json');
  const marker = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  assert.equal(marker.schemaVersion, 1);
  assert.equal(marker.experimentId, input.experimentId);
  assert.equal(marker.runId, input.runId);
  assert.equal(marker.terminalClass, 'aborted');
  assert.equal(marker.reason, input.reason);
  assert.equal(typeof marker.abortedAt, 'string');
}

async function assertAbortRefusals(input: { runRoot: string; experiments: string }): Promise<void> {
  await assert.rejects(
    () =>
      runArenaCommand(['abort', 'run-cli', '--reason', 'too late', '--root', input.experiments]),
    (error: unknown) =>
      error instanceof ArenaBundleError && error.code === 'arena.run_already_terminal'
  );
  assert.equal(existsSync(join(input.runRoot, 'sidecars', 'control', 'abort.json')), false);
  await assert.rejects(
    () =>
      runArenaCommand(['abort', 'run-missing', '--reason', 'stop', '--root', input.experiments]),
    (error: unknown) => error instanceof ArenaBundleError && error.code === 'arena.run_unknown'
  );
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
    ['abort', 'run-a', '--reason', ''],
  ]) {
    await assert.rejects(
      () => runArenaCommand(argv),
      (error: unknown) => error instanceof CommandError && error.code === 2
    );
  }
});

test('arena setup/run/export/abort exercise the frozen control surface', {
  skip: process.platform === 'win32',
}, async () => {
  await withArenaFixture(async ({ root }) => {
    const config = writeArenaConfig({ root });
    const experiments = join(root, 'experiments');
    const setupLines = await withHome({
      home: join(root, 'home'),
      fn: () =>
        captureStdout(() => runArenaCommand(['setup', config, '--root', experiments, '--json'])),
    });
    const setup = JSON.parse(setupLines.join('\n')) as {
      experimentId: string;
      path: string;
      materialized: boolean;
    };
    assert.equal(setup.materialized, true);
    assert.equal(setup.experimentId.startsWith('arena-'), true);

    const outputLines = await captureStdout(async () => {
      await assert.rejects(
        () => runArenaCommand(['run', setup.experimentId, '--root', experiments]),
        (error: unknown) =>
          error instanceof CommandError &&
          error.code === 1 &&
          error.message.includes('no measurement rows were fabricated for them')
      );
    });
    assert.equal(outputLines.length, 0);

    const runRoot = join(setup.path, 'runs', 'run-cli');
    writeTerminalRun({ runRoot, runId: 'run-cli' });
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
    assertAbortMarker({
      runRoot: join(setup.path, 'runs', 'run-stop'),
      experimentId: setup.experimentId,
      runId: 'run-stop',
      reason: 'operator stop',
    });
    await assertAbortRefusals({ runRoot, experiments });
  });
});
