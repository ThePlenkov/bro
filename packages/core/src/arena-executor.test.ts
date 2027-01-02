import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { abortArenaRunById } from './arena-abort.ts';
import {
  exportArenaExperiment,
  loadArenaExperiment,
  setupArenaExperiment,
} from './arena-bundle.ts';
import { readArenaExecutorCorpus } from './arena-corpus.ts';
import { executeArenaExperiment } from './arena-executor.ts';
import { terminalizeArenaLedger, writeArenaStartLedger } from './arena-executor-ledger.ts';
import { infrastructureScore, noncompletionScore } from './arena-executor-score.ts';
import { createArenaRunLayout } from './arena-isolation.ts';
import type { ArenaExperimentConfig } from './arena-manifest.ts';
import { planArenaRepetitions } from './arena-repetition.ts';
import { hashPluginTree } from './tree-manifest.ts';

const EXECUTOR_TEST_OPTIONS = { skip: process.platform === 'win32' } as const;
const NODE = process.execPath;
const KIND = 'fixture-kind';
const CORE_SHA = '1'.repeat(64);
const PLUGIN_SHA = '2'.repeat(64);

function withTemp<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-executor-'));
  return fn(root).finally(() => {
    rmSync(root, { recursive: true, force: true });
  });
}

function git(input: { args: string[]; cwd: string }): string {
  return execFileSync('/usr/bin/git', input.args, {
    cwd: input.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeExecutable(input: { path: string; content: string }): void {
  mkdirSync(dirname(input.path), { recursive: true });
  writeFileSync(input.path, `#!${NODE}\n${input.content}`);
  chmodSync(input.path, 0o755);
}

function pathRef(input: { path: string }): { type: 'path'; path: string; sha256: string } {
  return { type: 'path', path: input.path, sha256: hashPluginTree(input.path).treeHash };
}

function commitRepository(input: { path: string }): string {
  const path = input.path;
  git({ args: ['init', '--initial-branch=main'], cwd: path });
  git({ args: ['add', '.'], cwd: path });
  git({
    args: [
      '-c',
      'user.name=Arena Fixture',
      '-c',
      'user.email=arena@example.invalid',
      'commit',
      '-m',
      'fixture',
    ],
    cwd: path,
  });
  return git({ args: ['rev-parse', 'HEAD'], cwd: path });
}

function tarString(input: { header: Buffer; value: string; offset: number; length: number }): void {
  input.header.write(input.value, input.offset, Math.min(input.length, input.value.length), 'utf8');
}

function tarOctal(input: { header: Buffer; value: number; offset: number; length: number }): void {
  tarString({
    header: input.header,
    value: input.value.toString(8).padStart(input.length - 1, '0'),
    offset: input.offset,
    length: input.length - 1,
  });
}

function tarHeader(input: { name: string; size: number; directory?: boolean }): Buffer {
  const header = Buffer.alloc(512);
  tarString({ header, value: input.name, offset: 0, length: 100 });
  tarOctal({ header, value: input.directory === true ? 0o755 : 0o644, offset: 100, length: 8 });
  tarOctal({ header, value: 0, offset: 108, length: 8 });
  tarOctal({ header, value: 0, offset: 116, length: 8 });
  tarOctal({ header, value: input.size, offset: 124, length: 12 });
  tarOctal({ header, value: 0, offset: 136, length: 12 });
  header.fill(0x20, 148, 156);
  header.write(input.directory === true ? '5' : '0', 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
  return header;
}

function tarFile(input: { name: string; bytes: Buffer }): Buffer {
  const padding = Buffer.alloc((512 - (input.bytes.length % 512)) % 512);
  return Buffer.concat([
    tarHeader({ name: input.name, size: input.bytes.length }),
    input.bytes,
    padding,
  ]);
}

function runnerTarball(): Buffer {
  const bytes = Buffer.from('fixture toolchain directory\n', 'utf8');
  const archive = Buffer.concat([
    tarHeader({ name: 'toolchain/', size: 0, directory: true }),
    tarFile({ name: 'toolchain/README', bytes }),
    Buffer.alloc(1024),
  ]);
  return gzipSync(archive);
}

async function makeRunnerArtifact(input: {
  root: string;
}): Promise<{ type: 'tarball'; url: string; sha256: string; close(): Promise<void> }> {
  const content = join(input.root, 'runner-content');
  mkdirSync(join(content, 'toolchain'), { recursive: true });
  writeFileSync(join(content, 'toolchain', 'README'), 'fixture toolchain directory\n');
  const bytes = runnerTarball();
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
  if (address === null || typeof address === 'string')
    throw new TypeError('missing fixture TCP port');
  return {
    type: 'tarball',
    url: `http://127.0.0.1:${address.port}/runner.tgz`,
    sha256: hashPluginTree(content).treeHash,
    close: () =>
      new Promise<void>(resolvePromise => {
        server.close(() => {
          resolvePromise();
        });
        server.closeAllConnections();
        server.closeIdleConnections();
      }),
  };
}

const ADAPTER_SCRIPT = `const fs = require('node:fs');
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const input = flag('--input');
const workspace = flag('--workspace');
const output = flag('--output');
const spec = JSON.parse(fs.readFileSync(input + '/run-spec.json', 'utf8'));
let mode = 'complete';
try { mode = fs.readFileSync(workspace + '/adapter-mode', 'utf8').trim(); } catch {}
if (mode === 'crash') process.exit(2);
const writeEvidence = () => {
  const credential = mode === 'credential' ? process.env.ARENA_FIXTURE_CREDENTIAL || '' : '';
  const sessionId = 'session-' + spec.runId + credential;
  const startedAt = '2027-01-01T00:00:00Z';
  const finishedAt = '2027-01-01T00:00:01Z';
  const result = {
    schemaVersion: 1,
    runId: spec.runId,
    adapterKind: spec.adapterKind,
    adapterImplementation: spec.adapterImplementation,
    adapterArtifactSha256: spec.adapterArtifactSha256,
    requestedModel: spec.model,
    observedModel: credential === '' ? null : credential,
    sessionId,
    startedAt,
    finishedAt,
    elapsedMonoMs: 1,
    terminalStatus: 'completed',
    usage: { unavailable: 'fixture adapter exposes no usage' },
    artifacts: [],
    errors: [],
  };
  const events = [
    { runId: spec.runId, ts: startedAt, monoMs: 0, type: 'session_start', data: { sessionId } },
    { runId: spec.runId, ts: finishedAt, monoMs: 1, type: 'session_end', data: { sessionId } },
  ];
  fs.writeFileSync(output + '/result.json', JSON.stringify(result));
  fs.writeFileSync(output + '/events.jsonl', events.map(row => JSON.stringify(row)).join('\\n') + '\\n');
};
if (mode === 'background-worker') {
  const child = require('node:child_process').spawn(process.execPath, [
    '-e',
    'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "fired"), 350)',
    workspace + '/worker-fired',
  ], { stdio: 'ignore' });
  child.unref();
  writeEvidence();
}
else if (mode === 'timeout') {
  const runRoot = require('node:path').dirname(workspace);
  fs.mkdirSync(runRoot + '/sidecars', { recursive: true });
  fs.mkdirSync(runRoot + '/sidecar-redirect', { recursive: true });
  fs.symlinkSync(runRoot + '/sidecar-redirect', runRoot + '/sidecars/adapter', 'dir');
  fs.writeFileSync(output + '/result.json', '{}');
  setInterval(() => {}, 1000);
}
else if (mode === 'tamper-verification') {
  const runRoot = require('node:path').dirname(workspace);
  fs.mkdirSync(runRoot + '/verification/tampered', { recursive: true });
  writeEvidence();
}
else if (mode === 'slow') {
  fs.writeFileSync(output + '/adapter-started', 'started\\n');
  setTimeout(writeEvidence, 250);
}
else writeEvidence();
if (mode !== 'crash' && mode !== 'timeout') {
  const credential = process.env.ARENA_FIXTURE_CREDENTIAL || '';
  if (credential !== '') {
    const runRoot = require('node:path').dirname(workspace);
    const activationPath = runRoot + '/activation/activation.json';
    try {
      const activation = JSON.parse(fs.readFileSync(activationPath, 'utf8'));
      activation.diagnostics.push(credential);
      fs.writeFileSync(activationPath, JSON.stringify(activation));
    } catch {}
  }
}
`;

const TREATMENT_SCRIPT = `const fs = require('node:fs');
const args = process.argv.slice(2);
const output = args[args.indexOf('--output') + 1];
fs.writeFileSync(output + '/activation.json', JSON.stringify({
  schemaVersion: 1,
  filesWritten: [],
  env: {},
  integrations: [],
  diagnostics: [],
}));
`;

const VERIFIER_SCRIPT = `const fs = require('node:fs');
const crypto = require('node:crypto');
const args = process.argv.slice(2);
const output = args[args.indexOf('--output') + 1];
const workspace = args[args.indexOf('--workspace') + 1];
const revision = args[args.indexOf('--revision') + 1];
const criteria = args[args.indexOf('--criteria') + 1];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const selfSha = digest(fs.readFileSync(process.argv[1]));
const treeSha = digest(selfSha + ' 755 verify\\n');
let malformed = false;
try { malformed = fs.readFileSync(workspace + '/verdict-mode', 'utf8').trim() === 'malformed'; } catch {}
let writeError = '';
try { fs.writeFileSync(workspace + '/verifier-write', 'verification-copy-only\\n'); } catch (error) { writeError = String(error && error.message || error); }
const verdict = {
  schemaVersion: 1,
  verifier: { id: 'fixture-verifier', sha256: treeSha },
  startedAt: '2027-01-01T00:00:00Z',
  finishedAt: '2027-01-01T00:00:01Z',
  checks: [{ id: 'fixture-check', status: 'pass', required: true, detail: { fixture: true, writeError, workspace, revision, criteria, output, home: process.env.HOME } }],
};
fs.writeFileSync(output + '/verdict.json', malformed ? '{not json' : JSON.stringify(verdict));
`;

function writeAdapterArtifact(input: { root: string; mode: string }): string {
  const path = join(input.root, 'adapter-artifact');
  writeExecutable({ path: join(path, 'bin', 'arena-agent'), content: ADAPTER_SCRIPT });
  writeFileSync(
    join(path, 'arena-adapter.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: KIND,
      launcher: 'bin/arena-agent',
      credentialEnv: ['credential', 'activation-credential'].includes(input.mode)
        ? ['ARENA_FIXTURE_CREDENTIAL']
        : [],
      remoteExecution: false,
    })
  );
  return path;
}

function writeTreatmentArtifact(input: {
  root: string;
  arm: 'core-only' | 'plugin-under-test';
}): string {
  const { arm } = input;
  const path = join(input.root, `${arm}-artifact`);
  writeExecutable({ path: join(path, 'bin', 'arena-treatment'), content: TREATMENT_SCRIPT });
  writeFileSync(
    join(path, 'arena-treatment.json'),
    JSON.stringify({
      schemaVersion: 1,
      arm,
      coreArtifactSha256: CORE_SHA,
      pluginArtifactSha256: arm === 'plugin-under-test' ? PLUGIN_SHA : null,
      supportedAdapterKinds: [KIND],
    })
  );
  return path;
}

function writeVerifierArtifact(input: { root: string }): string {
  const path = join(input.root, 'verifier-artifact');
  writeExecutable({ path: join(path, 'verify'), content: VERIFIER_SCRIPT });
  return path;
}

function writeCorpusArtifact(input: { root: string; mode: string }): {
  path: string;
  revision: string;
} {
  const { mode } = input;
  const path = join(input.root, 'corpus-artifact');
  const repository = join(path, 'repository');
  mkdirSync(repository, { recursive: true });
  writeFileSync(join(repository, 'adapter-mode'), `${mode}\n`);
  writeFileSync(
    join(repository, 'verdict-mode'),
    `${mode === 'malformed-verdict' ? 'malformed' : 'valid'}\n`
  );
  writeFileSync(join(repository, 'README.md'), 'fixture repository\n');
  const revision = commitRepository({ path: repository });
  const packageDir = join(path, 'tasks', 'fixture-task');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, 'prompt.md'), 'Repair the fixture comparator.\n');
  writeFileSync(join(packageDir, 'criteria.json'), '{"checks":["fixture-check"]}\n');
  writeFileSync(
    join(path, 'arena-corpus.json'),
    JSON.stringify({
      schemaVersion: 1,
      repository: 'repository',
      tasks: [
        {
          taskId: 'fixture-task',
          revision,
          package: 'tasks/fixture-task',
          verification:
            mode === 'judge-task'
              ? { mode: 'judge' }
              : { mode: 'deterministic', verifierId: 'fixture-verifier' },
        },
      ],
    })
  );
  return { path, revision };
}

function fixtureNetworkPolicy(input: { mode: string }): ArenaExperimentConfig['networkPolicy'] {
  return input.mode === 'unsupported-network'
    ? { mode: 'allowlist', enforcement: 'iptables', allowlist: ['example.com'] }
    : { mode: 'open', enforcement: 'none', allowlist: [] };
}

function fixtureArtifactConfig(input: {
  runner: { type: 'tarball'; url: string; sha256: string };
  corpusPath: string;
  adapterPath: string;
  corePath: string;
  pluginPath: string;
  verifierPath: string;
}): Pick<
  ArenaExperimentConfig,
  'runner' | 'corpus' | 'agentEnvironments' | 'treatments' | 'verifiers'
> {
  return {
    runner: { version: 'fixture-runner-v1', artifact: input.runner },
    corpus: { id: 'fixture-corpus', artifact: pathRef({ path: input.corpusPath }) },
    agentEnvironments: [
      {
        id: 'fixture-env',
        adapterKind: KIND,
        adapterImplementation: 'fixture-adapter-v1',
        modelPin: 'fixture-model-v1',
        adapter: pathRef({ path: input.adapterPath }),
      },
    ],
    treatments: [
      { arm: 'bare', artifact: null },
      { arm: 'core-only', artifact: pathRef({ path: input.corePath }) },
      { arm: 'plugin-under-test', artifact: pathRef({ path: input.pluginPath }) },
    ],
    verifiers: [{ id: 'fixture-verifier', artifact: pathRef({ path: input.verifierPath }) }],
  };
}

function fixtureAnalysisPlan(): ArenaExperimentConfig['analysisPlan'] {
  return {
    primaryMetric: 'outcome',
    grouping: ['taskId', 'arm'],
    exclusions: [],
    minimumValidRuns: 3,
  };
}

function fixtureConfig(input: {
  mode: string;
  runner: { type: 'tarball'; url: string; sha256: string };
  corpusPath: string;
  adapterPath: string;
  corePath: string;
  pluginPath: string;
  verifierPath: string;
}): unknown {
  return {
    schemaVersion: 1,
    seed: `executor-fixture-${input.mode}`,
    ...fixtureArtifactConfig(input),
    hostImage: 'fixture-host@sha256:test',
    processToolchain: { entries: [{ name: 'fixture-runtime', version: '1', path: 'toolchain' }] },
    networkPolicy: fixtureNetworkPolicy({ mode: input.mode }),
    environmentClass: 'fixture-host',
    timeoutMs: input.mode === 'timeout' ? 500 : 2_000,
    repetitionsPerCell: 3,
    stopCondition: 'planned-attempts-complete',
    analysisPlan: fixtureAnalysisPlan(),
  };
}

async function makeFixture(input: { root: string; mode?: string }): Promise<{
  experimentId: string;
  path: string;
  experiments: string;
}> {
  const { root, mode = 'complete' } = input;
  const runner = await makeRunnerArtifact({ root });
  const corpus = writeCorpusArtifact({ root, mode });
  const config = fixtureConfig({
    mode,
    runner: { type: runner.type, url: runner.url, sha256: runner.sha256 },
    corpusPath: corpus.path,
    adapterPath: writeAdapterArtifact({ root, mode }),
    corePath: writeTreatmentArtifact({ root, arm: 'core-only' }),
    pluginPath: writeTreatmentArtifact({ root, arm: 'plugin-under-test' }),
    verifierPath: writeVerifierArtifact({ root }),
  });
  const experiments = join(root, 'experiments');
  try {
    const result = await setupArenaExperiment(config, {
      root: experiments,
      homeDir: join(root, 'home'),
    });
    return { experimentId: result.experimentId, path: result.path, experiments };
  } finally {
    await runner.close();
  }
}

function readLedger(input: { path: string; runId: string }): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(input.path, 'runs', input.runId, 'ledger.json'), 'utf8')
  ) as Record<string, unknown>;
}

async function plannedRows(fixture: { experimentId: string; path: string }) {
  const experiment = loadArenaExperiment(fixture.experimentId, {
    root: dirname(fixture.path),
  });
  const corpus = readArenaExecutorCorpus({
    corpusRoot: join(fixture.path, 'inputs', 'corpus'),
    manifest: experiment.manifest,
  });
  const plan = planArenaRepetitions({
    manifest: experiment.manifest,
    tasks: corpus.tasks.map(row => ({
      taskId: row.taskId,
      revision: row.revision,
      taskSha256: row.taskSha256,
    })),
    expectedExperimentId: fixture.experimentId,
  });
  return [...plan.runs].sort((left, right) => left.sequenceIndex - right.sequenceIndex);
}

function assertCompletedRunEvidence(input: {
  fixture: { path: string };
  run: { runId: string; arm: string; revision: string };
  orders: Map<string, string[]>;
  blockId: string;
}): void {
  const ledger = readLedger({ path: input.fixture.path, runId: input.run.runId });
  assert.equal(ledger.terminalClass, 'completed');
  assert.equal(ledger.outcome, 'pass');
  assert.equal(ledger.verificationGrounded, true);
  assert.equal(ledger.grounding, 'verification');
  assert.equal(ledger.validRepetition, true);
  assert.equal(
    existsSync(join(input.fixture.path, 'runs', input.run.runId, 'workspace', 'verifier-write')),
    false
  );
  const runRoot = join(input.fixture.path, 'runs', input.run.runId);
  const verdict = JSON.parse(
    readFileSync(join(runRoot, 'sidecars', 'verification', 'verdict.json'), 'utf8')
  ) as { checks: { detail: Record<string, unknown> }[] };
  const detail = verdict.checks[0]?.detail;
  assert.equal(detail?.revision, input.run.revision);
  assert.equal(detail?.criteria, join(runRoot, 'verification', 'criteria.json'));
  assert.equal(detail?.workspace, join(runRoot, 'verification', 'workspace'));
  assert.equal(detail?.output, join(runRoot, 'verification', 'output'));
  assert.equal(detail?.home, join(runRoot, 'verification', 'home'));
  assert.equal(
    readFileSync(join(runRoot, 'verification', 'criteria.json'), 'utf8'),
    readFileSync(join(runRoot, 'input', 'task', 'criteria.json'), 'utf8')
  );
  const spec = JSON.parse(readFileSync(join(runRoot, 'input', 'run-spec.json'), 'utf8')) as {
    orderIndex: number;
    arm: string;
    blindId: string;
  };
  assert.match(spec.blindId, /^blind-[0-9a-f]{64}$/);
  assert.equal(spec.arm, input.run.arm);
  const order = input.orders.get(input.blockId) ?? [];
  order[spec.orderIndex] = input.run.arm;
  input.orders.set(input.blockId, order);
}

function assertBlockOrders(orders: ReadonlyMap<string, readonly string[]>): void {
  for (const order of orders.values()) {
    assert.deepEqual([...order].sort(), ['bare', 'core-only', 'plugin-under-test']);
    assert.equal(order.length, 3);
  }
}

test(
  'executor executes a full randomized block protocol with verification-grounded rows',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
        abortPollMs: 20,
      });
      assert.equal(summary.plannedRuns, 9);
      assert.equal(summary.startedRuns, 9);
      assert.equal(summary.unavailableRuns, 0);
      assert.equal(summary.terminalCounts.completed, 9);
      const rows = await plannedRows(fixture);
      const orders = new Map<string, string[]>();
      for (const run of rows) {
        assertCompletedRunEvidence({ fixture, run, orders, blockId: run.blockId });
      }
      assertBlockOrders(orders);
      const second = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(second.startedRuns, 0);
      assert.equal(second.retainedTerminalRuns, 9);
      const exported = exportArenaExperiment({
        experimentId: fixture.experimentId,
        outputPath: join(root, 'rows.jsonl'),
        root: fixture.experiments,
      });
      assert.equal(exported.rowCount, 9);
    });
  }
);

test(
  'normally completed adapters cannot leave background workers mutating the workspace',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'background-worker' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.terminalCounts.completed, 9);
      const rows = await plannedRows(fixture);
      for (const run of rows) {
        assert.equal(
          existsSync(join(fixture.path, 'runs', run.runId, 'workspace', 'worker-fired')),
          false
        );
      }
    });
  }
);

test(
  'adapter crash evidence is infrastructure_error rather than agent failure',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'crash' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.terminalCounts.infrastructure_error, 9);
      assert.equal(summary.terminalCounts.completed, 0);
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const ledger = readLedger({ path: fixture.path, runId: first.runId });
      assert.equal(ledger.terminalClass, 'infrastructure_error');
      assert.equal(ledger.outcome, null);
      assert.equal(ledger.verificationGrounded, false);
    });
  }
);

test(
  'malformed verifier evidence is verification infrastructure failure',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'malformed-verdict' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.terminalCounts.verification_infrastructure_error, 9);
      assert.equal(summary.terminalCounts.completed, 0);
    });
  }
);

test(
  'runner-crash recovery terminalizes a started row and append-only terminal rows never rewrite',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root });
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const runRoot = join(fixture.path, 'runs', first.runId);
      createArenaRunLayout(runRoot);
      const start = {
        schemaVersion: 1,
        runId: first.runId,
        cellId: first.cellId,
        arm: first.arm,
        repeat: first.repeat,
        adapterEnvironment: first.adapterEnvironment,
        startedAt: '2027-01-01T00:00:00Z',
        artifactRefs: { fixture: 'start-evidence' },
      };
      writeArenaStartLedger({ runRoot, row: start });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.recoveredInterruptedRuns, 1);
      assert.equal(summary.startedRuns, 8);
      const recovered = readLedger({ path: fixture.path, runId: first.runId });
      assert.equal(recovered.terminalClass, 'interrupted_infrastructure_error');
      assert.throws(
        () =>
          terminalizeArenaLedger({
            runRoot,
            start,
            terminal: { terminalClass: 'completed', finishedAt: '2027-01-01T00:01:00Z' },
          }),
        /terminal rows are never rewritten/
      );

      const identityRoot = join(fixture.path, 'runs', 'identity-test');
      createArenaRunLayout(identityRoot);
      const identityStart = { ...start, runId: 'identity-test' };
      writeArenaStartLedger({ runRoot: identityRoot, row: identityStart });
      assert.throws(
        () =>
          terminalizeArenaLedger({
            runRoot: identityRoot,
            start: identityStart,
            terminal: {
              runId: 'rewritten-identity',
              finishedAt: '2027-01-01T00:01:00Z',
              terminalClass: 'infrastructure_error',
              outcome: null,
              validRepetition: false,
              verificationGrounded: false,
              grounding: 'none',
            },
          }),
        /start-owned identity keys/
      );
      assert.throws(
        () =>
          terminalizeArenaLedger({
            runRoot: identityRoot,
            start: identityStart,
            terminal: {
              finishedAt: '2027-01-01T00:01:00Z',
              terminalClass: 'completed',
              outcome: null,
              validRepetition: false,
              verificationGrounded: false,
              grounding: 'none',
            },
          }),
        /outcome or grounding provenance/
      );
      const preserved = JSON.parse(readFileSync(join(identityRoot, 'ledger.json'), 'utf8')) as {
        terminalClass?: unknown;
      };
      assert.equal(preserved.terminalClass, undefined);
    });
  }
);

async function waitForFixture(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('fixture wait timed out');
}

test(
  'explicit operator abort kills the live adapter and is ledgered as aborted',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'slow' });
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const execution = executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
        abortPollMs: 10,
      });
      await waitForFixture(() =>
        existsSync(join(fixture.path, 'runs', first.runId, 'output', 'adapter-started'))
      );
      abortArenaRunById({
        runId: first.runId,
        reason: 'fixture operator intervention',
        root: fixture.experiments,
      });
      const summary = await execution;
      assert.equal(summary.terminalCounts.aborted, 1);
      assert.equal(summary.terminalCounts.completed, 8);
      const ledger = readLedger({ path: fixture.path, runId: first.runId });
      assert.equal(ledger.terminalClass, 'aborted');
      assert.equal(ledger.outcome, null);
      assert.equal(ledger.verificationGrounded, false);
      assert.equal(
        (ledger.adapter as { externallyAborted?: boolean } | undefined)?.externallyAborted,
        true
      );
    });
  }
);

test(
  'declared credential bytes are redacted from ledger, export, and copied sidecars',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const secret = `fixture-${randomBytes(12).toString('hex')}`;
      const fixture = await makeFixture({ root, mode: 'credential' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: { ARENA_FIXTURE_CREDENTIAL: secret },
      });
      assert.equal(summary.terminalCounts.infrastructure_error, 9);
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const ledger = readLedger({ path: fixture.path, runId: first.runId });
      const adapter = ledger.adapter as
        | {
            observedModel?: unknown;
            sessionId?: unknown;
            adapterMetadataRedacted?: boolean;
            exposedSecretNames?: string[];
          }
        | undefined;
      assert.equal(adapter?.observedModel, null);
      assert.equal(adapter?.sessionId, null);
      assert.equal(adapter?.adapterMetadataRedacted, true);
      assert.deepEqual(adapter?.exposedSecretNames, ['ARENA_FIXTURE_CREDENTIAL']);
      const firstRoot = join(fixture.path, 'runs', first.runId);
      assert.equal(existsSync(join(firstRoot, 'sidecars', 'adapter', 'result.json')), false);
      assert.equal(existsSync(join(firstRoot, 'sidecars', 'adapter', 'events.jsonl')), false);
      const nonBare = rows.find(row => row.arm !== 'bare');
      if (nonBare === undefined) throw new TypeError('missing non-bare planned row');
      assert.equal(
        existsSync(
          join(fixture.path, 'runs', nonBare.runId, 'sidecars', 'activation', 'activation.json')
        ),
        false
      );
      const output = join(root, 'rows.jsonl');
      exportArenaExperiment({
        experimentId: fixture.experimentId,
        outputPath: output,
        root: fixture.experiments,
      });
      assert.equal(readFileSync(output, 'utf8').includes(secret), false);
    });
  }
);

test(
  'activation-only credential exposure terminalizes as infrastructure error',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const secret = `fixture-${randomBytes(12).toString('hex')}`;
      const fixture = await makeFixture({ root, mode: 'activation-credential' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: { ARENA_FIXTURE_CREDENTIAL: secret },
      });
      assert.equal(summary.terminalCounts.completed, 3);
      assert.equal(summary.terminalCounts.infrastructure_error, 6);
      const rows = await plannedRows(fixture);
      const nonBare = rows.find(row => row.arm !== 'bare');
      if (nonBare === undefined) throw new TypeError('missing non-bare planned row');
      const ledger = readLedger({ path: fixture.path, runId: nonBare.runId });
      assert.equal(ledger.terminalClass, 'infrastructure_error');
      assert.equal(ledger.outcome, null);
      assert.equal(
        JSON.stringify(ledger.scoringIssues).includes('activation evidence exposed'),
        true
      );
      const output = join(root, 'activation-rows.jsonl');
      exportArenaExperiment({
        experimentId: fixture.experimentId,
        outputPath: output,
        root: fixture.experiments,
      });
      assert.equal(readFileSync(output, 'utf8').includes(secret), false);
    });
  }
);

test(
  'overlapping same-process executor calls serialize instead of recovering live attempts',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'slow' });
      const invoke = () =>
        executeArenaExperiment({
          experimentId: fixture.experimentId,
          root: fixture.experiments,
          parentEnv: {},
          abortPollMs: 20,
        });
      const [first, second] = await Promise.all([invoke(), invoke()]);
      assert.equal(first.startedRuns + second.startedRuns, 9);
      assert.equal(first.retainedTerminalRuns + second.retainedTerminalRuns, 9);
      assert.equal(first.recoveredInterruptedRuns + second.recoveredInterruptedRuns, 0);
      assert.equal(first.terminalCounts.aborted + second.terminalCounts.aborted, 0);
    });
  }
);

test(
  'preflight-ineligible cells are structured unavailable diagnostics without fabricated rows',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'unsupported-network' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.startedRuns, 0);
      assert.equal(summary.unavailableRuns, 9);
      assert.equal(summary.unavailable.length, 9);
      assert.equal(summary.unavailable[0]?.code, 'arena.network_ineligible');
      const rows = await plannedRows(fixture);
      assert.equal(existsSync(join(fixture.path, 'runs', rows[0]?.runId ?? '')), false);
    });
  }
);

test(
  'ledgerless planned run roots are unavailable evidence conflicts, never reused',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root });
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      mkdirSync(join(fixture.path, 'runs', first.runId), { recursive: true });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      const conflict = summary.rows.find(row => row.runId === first.runId);
      assert.equal(conflict?.status, 'unavailable');
      assert.equal(conflict?.diagnostics?.[0]?.code, 'arena.run_root_conflict');
      assert.equal(existsSync(join(fixture.path, 'runs', first.runId, 'ledger.json')), false);
      assert.equal(summary.ledgerlessRunIds.includes(first.runId), true);
    });
  }
);

test(
  'adapter timeout is a valid protocol-timeout failure without verification',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'timeout' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.terminalCounts.timeout, 9);
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const ledger = readLedger({ path: fixture.path, runId: first.runId });
      assert.equal(ledger.terminalClass, 'timeout');
      assert.equal(ledger.outcome, 'fail');
      assert.equal(ledger.validRepetition, true);
      assert.equal(ledger.grounding, 'protocol-timeout');
      assert.equal(ledger.verificationGrounded, false);
      assert.match(
        JSON.stringify(ledger.scoringIssues),
        /adapter evidence could not be copied intact/
      );
      const firstRoot = join(fixture.path, 'runs', first.runId);
      assert.equal(existsSync(join(firstRoot, 'sidecar-redirect', 'result.json')), false);
    });
  }
);

test(
  'verification-root tampering is verification infrastructure failure',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'tamper-verification' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.terminalCounts.verification_infrastructure_error, 9);
      const rows = await plannedRows(fixture);
      const first = rows[0];
      if (first === undefined) throw new TypeError('missing first planned row');
      const ledger = readLedger({ path: fixture.path, runId: first.runId });
      assert.equal(ledger.terminalClass, 'verification_infrastructure_error');
      assert.match(
        JSON.stringify(ledger.scoringIssues),
        /verification workspace preparation failed/
      );
    });
  }
);

test(
  'judge-only cells are unavailable rather than ungrounded completions',
  EXECUTOR_TEST_OPTIONS,
  async () => {
    await withTemp(async root => {
      const fixture = await makeFixture({ root, mode: 'judge-task' });
      const summary = await executeArenaExperiment({
        experimentId: fixture.experimentId,
        root: fixture.experiments,
        parentEnv: {},
      });
      assert.equal(summary.startedRuns, 0);
      assert.equal(summary.unavailableRuns, 9);
      assert.equal(summary.unavailable[0]?.code, 'arena.judge_unavailable');
    });
  }
);
test('credential exposure downgrades preserve measured noncompletion classes', () => {
  const exposure = {
    path: 'sidecars.activation',
    message: 'activation evidence exposed a credential',
  };
  for (const terminalClass of ['aborted', 'timeout'] as const) {
    const measured = noncompletionScore(terminalClass);
    const score = infrastructureScore({ ...measured, issues: Object.freeze([exposure]) });
    assert.equal(score.terminalClass, terminalClass);
    assert.deepEqual(score.issues.at(-1), exposure);
  }
});
