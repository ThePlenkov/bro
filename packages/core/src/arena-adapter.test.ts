import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ARENA_ADAPTER_METADATA_FILE,
  ARENA_EVENTS_FILE,
  ARENA_OUTPUT_SCAN_MAX_BYTES,
  ARENA_RESULT_FILE,
  ArenaAdapterError,
  type ArenaAdapterEvent,
  type ArenaAdapterResult,
  type ArenaRunSpec,
  arenaAdapterEvidenceIssues,
  arenaAdapterRunArgs,
  arenaAdapterRunBindingIssues,
  arenaTaskPackageIssues,
  classifyArenaAdapterOutcome,
  inspectArenaAdapterOutput,
  invokeArenaAdapter,
  isArenaArtifactRelativePath,
  isArenaCredentialEnvName,
  parseArenaAdapterMetadata,
  parseArenaAdapterResult,
  parseArenaEventsJsonl,
  parseArenaRunSpec,
  readArenaAdapterArtifact,
  scanArenaOutputForSecrets,
  serializeArenaRunSpec,
} from './arena-adapter.ts';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const REVISION = 'c'.repeat(40);

function withTemp<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-adapter-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withTempAsync<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-adapter-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function metadata(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'codex',
    launcher: 'bin/arena-agent',
    credentialEnv: ['HOST_SPECIFIC_TOKEN'],
    remoteExecution: false,
  };
}

function runSpec(root: string): ArenaRunSpec {
  return {
    schemaVersion: 1,
    experimentId: 'arena-0123456789abcdef',
    runId: 'run-a',
    cellId: 'cell-a',
    repeat: 1,
    arm: 'bare',
    blindId: 'blind-a',
    taskId: 'task-a',
    taskSha256: SHA,
    revision: REVISION,
    adapterEnvironment: 'env-a',
    adapterImplementation: 'adapter-v1',
    adapterArtifactSha256: OTHER_SHA,
    adapterKind: 'codex',
    model: 'model-pin-v1',
    timeoutMs: 30_000,
    networkPolicy: { mode: 'offline', enforcement: 'test', allowlist: [] },
    environmentClass: 'unit-test',
    orderIndex: 0,
    paths: {
      input: join(root, 'input'),
      workspace: join(root, 'workspace'),
      output: join(root, 'output'),
    },
    retry: {
      attempt: 0,
      automatic: false,
      maxCount: 0,
      retryableClasses: [],
      costAttribution: 'new-attempt',
    },
  };
}

function resultFixture(
  status: ArenaAdapterResult['terminalStatus'] = 'completed'
): ArenaAdapterResult {
  return {
    schemaVersion: 1,
    runId: 'run-a',
    adapterKind: 'codex',
    adapterImplementation: 'adapter-v1',
    adapterArtifactSha256: OTHER_SHA,
    requestedModel: 'model-pin-v1',
    observedModel: null,
    sessionId: 'session-a',
    startedAt: '2027-01-01T00:00:00Z',
    finishedAt: '2027-01-01T00:01:00Z',
    elapsedMonoMs: 1_000,
    terminalStatus: status,
    usage: { unavailable: 'host exposes no usage' },
    artifacts: [],
    errors: [],
  };
}

function eventFixture(
  type: string,
  monoMs: number,
  data: Record<string, unknown> = {}
): ArenaAdapterEvent {
  return {
    runId: 'run-a',
    ts: '2027-01-01T00:00:00Z',
    monoMs,
    type,
    data,
  };
}

function validEvents(): ArenaAdapterEvent[] {
  return [
    eventFixture('session_start', 0, { sessionId: 'session-a' }),
    eventFixture('usage', 500, { inputTokens: 3 }),
    eventFixture('session_end', 1_000, { sessionId: 'session-a' }),
  ];
}

test('adapter artifact metadata validates the exact BRO-70 contract', () => {
  const parsed = parseArenaAdapterMetadata(metadata());
  assert.deepEqual(parsed, metadata());
  assert.deepEqual(
    arenaAdapterRunArgs({ inputDir: '/in', workspaceDir: '/work', outputDir: '/out' }),
    ['run', '--input', '/in', '--workspace', '/work', '--output', '/out']
  );
  assert.equal(isArenaArtifactRelativePath('bin/arena-agent'), true);
  assert.equal(isArenaArtifactRelativePath('../escape'), false);
  assert.equal(isArenaArtifactRelativePath('bin\\\\agent'), false);
  assert.equal(isArenaCredentialEnvName('HOST_SPECIFIC_TOKEN'), true);
  assert.equal(isArenaCredentialEnvName('1TOKEN'), false);
});

test('adapter metadata rejects traversal, duplicate credentials, and unknown keys', () => {
  const rows = [
    { ...metadata(), launcher: '../bin/agent' },
    { ...metadata(), credentialEnv: ['TOKEN', 'TOKEN'] },
    { ...metadata(), credentialEnv: ['PATH'] },
    { ...metadata(), kind: 'Codex' },
    { ...metadata(), credentialEnv: ['TOKEN'], extra: true },
  ];
  for (const row of rows) {
    assert.throws(() => parseArenaAdapterMetadata(row), ArenaAdapterError);
  }
});

test('readArenaAdapterArtifact requires the declared artifact-relative launcher file', () => {
  withTemp(root => {
    writeFileSync(join(root, ARENA_ADAPTER_METADATA_FILE), `\uFEFF${JSON.stringify(metadata())}`);
    assert.throws(() => readArenaAdapterArtifact(root), /launcher/);
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'arena-agent'), '# fixture\n');
    const artifact = readArenaAdapterArtifact(root);
    assert.equal(artifact.metadata.kind, 'codex');
    assert.equal(artifact.launcherPath, join(root, 'bin', 'arena-agent'));
  });
});

test('adapter artifact launchers reject intermediate symlink escapes', {
  skip: process.platform === 'win32',
}, () => {
  withTemp(root => {
    writeFileSync(join(root, ARENA_ADAPTER_METADATA_FILE), JSON.stringify(metadata()));
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'arena-agent'), '# outside fixture\n');
    symlinkSync(outside, join(root, 'bin'), 'dir');
    assert.throws(() => readArenaAdapterArtifact(root), /regular file inside/);
  });
});

test('run spec round-trips canonical schema 1 and rejects mutable or relative protocol input', () => {
  withTemp(root => {
    const spec = runSpec(root);
    assert.deepEqual(parseArenaRunSpec(JSON.parse(serializeArenaRunSpec(spec))), spec);
    assert.equal(serializeArenaRunSpec(spec).endsWith('\n'), true);
    assert.throws(
      () => parseArenaRunSpec({ ...spec, timeoutMs: 21_600_000 }),
      /arena\.agent ceiling/
    );
    const relative = structuredClone(spec);
    relative.paths.workspace = 'workspace';
    assert.throws(() => parseArenaRunSpec(relative), /absolute run-local path/);
    assert.throws(() => parseArenaRunSpec({ ...spec, orchestrator: true }), ArenaAdapterError);
    for (const networkPolicy of [
      { mode: 'allowlist', enforcement: 'test', allowlist: [] },
      { mode: 'offline', enforcement: 'test', allowlist: ['api.example.invalid'] },
    ]) {
      assert.throws(
        () => parseArenaRunSpec({ ...spec, networkPolicy }),
        /networkPolicy\.allowlist/
      );
    }
  });
});

test('result schema keeps unknown telemetry explicit and rejects zero-like usage absence', () => {
  const valid = resultFixture();
  assert.deepEqual(parseArenaAdapterResult(JSON.parse(JSON.stringify(valid))), valid);
  const lowercaseRfc3339 = {
    ...valid,
    startedAt: '2027-01-01t00:00:00z',
    finishedAt: '2027-01-01t00:01:00z',
  };
  assert.deepEqual(parseArenaAdapterResult(lowercaseRfc3339), lowercaseRfc3339);
  const rawUsage = { ...valid, usage: { inputTokens: 10, cost: null } };
  assert.deepEqual(parseArenaAdapterResult(rawUsage), rawUsage);
  for (const usage of [{}, { unavailable: '' }, { unavailable: 'x', inputTokens: 0 }]) {
    assert.throws(() => parseArenaAdapterResult({ ...valid, usage }), /usage/);
  }
  const missingObserved = { ...valid, observedModel: undefined };
  assert.throws(() => parseArenaAdapterResult(missingObserved), ArenaAdapterError);
});

test('events validate one logical ordered session and run identity', () => {
  const result = resultFixture();
  assert.deepEqual(arenaAdapterEvidenceIssues({ result, events: validEvents() }), []);
  const noSessionIds = validEvents().map(row => ({ ...row, data: {} }));
  assert.match(
    arenaAdapterEvidenceIssues({ result, events: noSessionIds })
      .map(row => row.message)
      .join('\n'),
    /must match the completed result session/
  );
  const rows = validEvents();
  assert.deepEqual(
    parseArenaEventsJsonl(rows.map(row => JSON.stringify(row)).join('\n') + '\n'),
    rows
  );
  const decreasing = [rows[0], rows[2], rows[1]];
  assert.match(
    arenaAdapterEvidenceIssues({ result, events: decreasing })
      .map(row => row.message)
      .join('\n'),
    /must not decrease/
  );
  const missingEnd = rows.slice(0, 2);
  assert.match(
    arenaAdapterEvidenceIssues({ result, events: missingEnd })
      .map(row => row.message)
      .join('\n'),
    /exactly one session_end/
  );
  const wrongRun = rows.map(row => ({ ...row, runId: 'run-b' }));
  assert.match(
    arenaAdapterEvidenceIssues({ result, events: wrongRun })
      .map(row => row.message)
      .join('\n'),
    /must match result\.json runId/
  );
});

test('result provenance is bound to the runner-owned run spec', () => {
  withTemp(root => {
    const spec = runSpec(root);
    assert.deepEqual(arenaAdapterRunBindingIssues({ spec, result: resultFixture() }), []);
    const rebound = { ...resultFixture(), requestedModel: 'another-model' };
    assert.match(
      arenaAdapterRunBindingIssues({ spec, result: rebound })
        .map(row => row.path)
        .join('\n'),
      /requestedModel/
    );
  });
});

test('evidence rejects secondary sessions and intervention completion laundering', () => {
  const result = resultFixture();
  const secondary = [
    ...validEvents(),
    eventFixture('session_start', 1_100, { sessionId: 'session-b' }),
    eventFixture('session_end', 1_200, { sessionId: 'session-b' }),
  ];
  const messages = arenaAdapterEvidenceIssues({ result, events: secondary })
    .map(row => row.message)
    .join('\n');
  assert.match(messages, /exactly one session_start/);
  const intervened = [validEvents()[0], eventFixture('intervention', 400), validEvents()[2]];
  assert.match(
    arenaAdapterEvidenceIssues({ result, events: intervened })
      .map(row => row.message)
      .join('\n'),
    /terminates the run as aborted/
  );
  const adapterError = resultFixture('adapter_error');
  assert.match(
    arenaAdapterEvidenceIssues({ result: adapterError, events: validEvents() })
      .map(row => row.message)
      .join('\n'),
    /requires an error event/
  );
});

test('valid timeout results classify as timeout; invalid ones degrade to infrastructure', () => {
  const timeoutInspection = { result: resultFixture('timeout'), events: validEvents(), issues: [] };
  assert.equal(
    classifyArenaAdapterOutcome({ exitCode: 0, timedOut: false, inspection: timeoutInspection }),
    'timeout'
  );
  const invalidTimeout = { ...timeoutInspection, issues: [{ path: 'events', message: 'missing' }] };
  assert.equal(
    classifyArenaAdapterOutcome({ exitCode: 0, timedOut: false, inspection: invalidTimeout }),
    'infrastructure_error'
  );
});

test('outcome classification treats exit status as infrastructure-only', () => {
  const inspection = { result: resultFixture(), events: validEvents(), issues: [] };
  assert.equal(
    classifyArenaAdapterOutcome({ exitCode: 7, timedOut: false, inspection }),
    'completed'
  );
  assert.equal(classifyArenaAdapterOutcome({ exitCode: 0, timedOut: true, inspection }), 'timeout');
  const malformed = { ...inspection, issues: [{ path: 'events', message: 'missing' }] };
  assert.equal(
    classifyArenaAdapterOutcome({ exitCode: 0, timedOut: false, inspection: malformed }),
    'infrastructure_error'
  );
  const abortedInspection = { ...inspection, result: resultFixture('aborted') };
  assert.equal(
    classifyArenaAdapterOutcome({ exitCode: 0, timedOut: false, inspection: abortedInspection }),
    'aborted'
  );
});

test('inspectArenaAdapterOutput reports missing evidence instead of agent failure', () => {
  withTemp(root => {
    const output = join(root, 'output');
    mkdirSync(output);
    const empty = inspectArenaAdapterOutput(output);
    assert.equal(empty.result, undefined);
    assert.ok(empty.issues.length >= 2);
    writeFileSync(join(output, ARENA_RESULT_FILE), JSON.stringify(resultFixture()));
    writeFileSync(
      join(output, ARENA_EVENTS_FILE),
      validEvents()
        .map(row => JSON.stringify(row))
        .join('\n') + '\n'
    );
    const complete = inspectArenaAdapterOutput(output);
    assert.deepEqual(complete.issues, []);
    assert.equal(complete.result?.terminalStatus, 'completed');
  });
});

test('secret scanning finds exact credential bytes anywhere below output', () => {
  withTemp(root => {
    const output = join(root, 'output');
    mkdirSync(join(output, 'transcript'), { recursive: true });
    writeFileSync(join(output, 'transcript', 'raw.log'), 'prefix other-secret-value suffix');
    writeFileSync(join(output, 'transcript', 'super-secret-value.log'), 'clean\n');
    const scan = scanArenaOutputForSecrets({
      outputDir: output,
      secrets: [
        { name: 'HOST_SPECIFIC_TOKEN', value: 'super-secret-value' },
        { name: 'OTHER_TOKEN', value: 'other-secret-value' },
      ],
    });
    assert.deepEqual(scan.exposedNames, ['HOST_SPECIFIC_TOKEN', 'OTHER_TOKEN']);
    assert.deepEqual(scan.issues, []);
    rmSync(output, { recursive: true, force: true });
    const missing = scanArenaOutputForSecrets({ outputDir: output, secrets: [] });
    assert.deepEqual(missing.exposedNames, []);
    assert.match(
      missing.issues.map(row => row.message).join('\n'),
      /output evidence must be readable/
    );
  });
});

test('output secret scanning fails closed at the byte-evidence bound', () => {
  withTemp(root => {
    const output = join(root, 'output');
    mkdirSync(output);
    const huge = join(output, 'a-huge.bin');
    writeFileSync(huge, 'x');
    truncateSync(huge, ARENA_OUTPUT_SCAN_MAX_BYTES + 1);
    writeFileSync(join(output, 'z-later.log'), 'super-secret-value');
    const scan = scanArenaOutputForSecrets({
      outputDir: output,
      secrets: [{ name: 'HOST_SPECIFIC_TOKEN', value: 'super-secret-value' }],
    });
    assert.deepEqual(scan.exposedNames, []);
    assert.deepEqual(scan.issues, [
      {
        path: 'a-huge.bin',
        message: `regular file exceeds ${ARENA_OUTPUT_SCAN_MAX_BYTES} bytes`,
      },
    ]);
  });
});

test('task packages compare bytes and detect arm-label disclosure without substring false positives', () => {
  const prompt = Buffer.from('Fix the comparator and compare behavior.\n');
  const criteria = Buffer.from('{"checks":[]}\n');
  const identical = ['bare', 'core-only', 'plugin-under-test'].map(arm => ({
    arm,
    prompt,
    criteria,
  }));
  assert.deepEqual(arenaTaskPackageIssues({ arms: identical }), []);
  const different = identical.map(row => ({ ...row, criteria: Buffer.from(`${row.arm}\n`) }));
  assert.match(
    arenaTaskPackageIssues({ arms: different })
      .map(row => row.message)
      .join('\n'),
    /byte-identical/
  );
  const disclosed = identical.map(row => ({
    ...row,
    prompt: Buffer.from('Use plugin-under-test now.\n'),
  }));
  assert.match(
    arenaTaskPackageIssues({ arms: disclosed })
      .map(row => row.message)
      .join('\n'),
    /must not disclose arm label/
  );
  const leadingDisclosure = identical.map(row => ({
    ...row,
    prompt: Buffer.from('bare fixes the bug'),
  }));
  assert.match(
    arenaTaskPackageIssues({ arms: leadingDisclosure })
      .map(row => row.message)
      .join('\n'),
    /must not disclose arm label bare/
  );
  assert.match(
    arenaTaskPackageIssues({ arms: identical.slice(0, 2) })
      .map(row => row.message)
      .join('\n'),
    /exactly one package for every arm/
  );
});

const NODE_ADAPTER_SCRIPT = `const fs = require('node:fs');
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const output = value('--output');
const events = [
  { runId: 'run-a', ts: '2027-01-01T00:00:00Z', monoMs: 0, type: 'session_start', data: { sessionId: 'session-a' } },
  { runId: 'run-a', ts: '2027-01-01T00:00:01Z', monoMs: 1, type: 'session_end', data: { sessionId: 'session-a' } },
];
const result = {
  schemaVersion: 1,
  runId: 'run-a',
  adapterKind: 'codex',
  adapterImplementation: 'adapter-v1',
  adapterArtifactSha256: '${OTHER_SHA}',
  requestedModel: 'model-pin-v1',
  observedModel: null,
  sessionId: 'session-a',
  startedAt: '2027-01-01T00:00:00Z',
  finishedAt: '2027-01-01T00:00:01Z',
  elapsedMonoMs: 1,
  terminalStatus: 'completed',
  usage: { unavailable: 'fixture' },
  artifacts: [],
  errors: [],
};
fs.writeFileSync(output + '/result.json', JSON.stringify(result));
fs.writeFileSync(output + '/events.jsonl', events.map(row => JSON.stringify(row)).join('\\n') + '\\n');
process.exit(Number(process.env.FIXTURE_EXIT ?? '0'));
`;

test('invokeArenaAdapter accepts completion evidence even when the launcher exits nonzero', async () => {
  await withTempAsync(async root => {
    for (const dir of ['input', 'workspace', 'output'])
      mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'workspace', 'run'), NODE_ADAPTER_SCRIPT);
    writeFileSync(join(root, 'input', 'run-spec.json'), serializeArenaRunSpec(runSpec(root)));
    const outcome = await invokeArenaAdapter({
      launcherPath: process.execPath,
      inputDir: join(root, 'input'),
      workspaceDir: join(root, 'workspace'),
      outputDir: join(root, 'output'),
      env: { FIXTURE_EXIT: '7' },
      timeoutMs: 30_000,
      secrets: [],
    });
    assert.equal(outcome.exitCode, 7);
    assert.equal(outcome.timedOut, false);
    assert.equal(outcome.terminalClass, 'completed');
    assert.deepEqual(outcome.secretScan.exposedNames, []);
  });
});

test('invokeArenaAdapter timeout kills the launcher process tree before classification', async () => {
  await withTempAsync(async root => {
    for (const dir of ['input', 'workspace', 'output'])
      mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(
      join(root, 'workspace', 'run'),
      `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[process.argv.indexOf('--output') + 1] + '/child.pid', String(child.pid));
setInterval(() => {}, 1000);
`
    );
    const spec = runSpec(root);
    spec.timeoutMs = 1_000;
    writeFileSync(join(root, 'input', 'run-spec.json'), serializeArenaRunSpec(spec));
    const outcome = await invokeArenaAdapter({
      launcherPath: process.execPath,
      inputDir: join(root, 'input'),
      workspaceDir: join(root, 'workspace'),
      outputDir: join(root, 'output'),
      env: {},
      timeoutMs: 1_000,
      secrets: [],
    });
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.terminalClass, 'timeout');
    const childPid = Number(readFileSync(join(root, 'output', 'child.pid'), 'utf8'));
    let childGone = false;
    for (let attempt = 0; attempt < 40 && !childGone; attempt += 1) {
      try {
        process.kill(childPid, 0);
      } catch {
        childGone = true;
      }
      if (!childGone) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(childGone, true);
  });
});
