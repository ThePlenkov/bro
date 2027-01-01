import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  ARENA_ACTIVATION_FILE,
  ArenaIsolationError,
  activateArenaTreatment,
  arenaAdapterSecrets,
  arenaBareEligibilityIssues,
  arenaNetworkEligibilityIssues,
  arenaTreatmentActivationArgs,
  assertArenaEmptyOutput,
  buildArenaRunEnvironment,
  cloneArenaWorkspace,
  copyArenaTaskPackage,
  createArenaRunLayout,
  mergeEnvironmentLayers,
  parseArenaTreatmentActivation,
  parseArenaTreatmentMetadata,
  prepareArenaAdapterRun,
  readArenaTreatmentActivation,
  writeArenaRunSpecFile,
} from './arena-isolation.ts';
import { parseArenaRunSpec, type ArenaRunSpec } from './arena-adapter.ts';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const REVISION_ZERO = '0'.repeat(40);

function withTemp<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-isolation-'));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withTempAsync<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'bro-arena-isolation-'));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function environmentInput(root: string) {
  return {
    homeDir: join(root, 'home'),
    xdgStateDir: join(root, 'home', 'xdg', 'state'),
    xdgConfigDir: join(root, 'home', 'xdg', 'config'),
    xdgCacheDir: join(root, 'home', 'xdg', 'cache'),
    tmpDir: join(root, 'tmp'),
    toolchainPaths: [join(root, 'toolchain', 'bin'), join(root, 'git', 'bin')],
    credentialEnv: ['HOST_RUNTIME'],
    parentEnv: {
      HOST_RUNTIME: 'secret-value',
      UNRELATED: 'must-not-leak',
      PATH: '/operator/bin',
    },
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
    revision: REVISION_ZERO,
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

test('treatment metadata enforces arm artifact shape and supported host kinds', () => {
  const core = {
    schemaVersion: 1,
    arm: 'core-only',
    coreArtifactSha256: SHA,
    pluginArtifactSha256: null,
    supportedAdapterKinds: ['codex', 'local'],
  };
  assert.deepEqual(parseArenaTreatmentMetadata(core), core);
  const plugin = { ...core, arm: 'plugin-under-test', pluginArtifactSha256: OTHER_SHA };
  assert.deepEqual(parseArenaTreatmentMetadata(plugin), plugin);
  for (const row of [
    { ...core, arm: 'bare' },
    { ...core, pluginArtifactSha256: OTHER_SHA },
    { ...plugin, pluginArtifactSha256: null },
    { ...plugin, pluginArtifactSha256: SHA },
    { ...core, supportedAdapterKinds: ['codex', 'codex'] },
  ]) {
    assert.throws(() => parseArenaTreatmentMetadata(row), ArenaIsolationError);
  }
});

test('activation schema validates declared roots, env grammar, and secret-like variables', () => {
  const valid = {
    schemaVersion: 1,
    filesWritten: [{ root: 'workspace', path: '.agent/instructions.md' }],
    env: { ARENA_FIXTURE: 'on' },
    integrations: ['declarative-instructions'],
    diagnostics: ['ok'],
  };
  assert.deepEqual(parseArenaTreatmentActivation(valid), valid);
  const withPath = {
    ...valid,
    env: { PATH: `/run-local/bin${delimiter}/toolchain/bin` },
  };
  assert.deepEqual(parseArenaTreatmentActivation(withPath), withPath);
  assert.deepEqual(
    arenaTreatmentActivationArgs({
      workspaceDir: '/w',
      homeDir: '/h',
      hostKind: 'codex',
      outputDir: '/o',
    }),
    ['activate', '--workspace', '/w', '--home', '/h', '--host-kind', 'codex', '--output', '/o']
  );
  for (const row of [
    { ...valid, filesWritten: [{ root: 'workspace', path: '../escape' }] },
    { ...valid, filesWritten: [{ root: 'workspace', path: '.git/hooks/pre-commit' }] },
    { ...valid, env: { PATH: `relative/bin${delimiter}/toolchain/bin` } },
    { ...valid, env: { HOST_API_KEY: 'secret' } },
    { ...valid, env: { '1BAD': 'x' } },
    {
      ...valid,
      filesWritten: [
        { root: 'workspace', path: 'same' },
        { root: 'workspace', path: 'same' },
      ],
    },
  ]) {
    assert.throws(() => parseArenaTreatmentActivation(row), ArenaIsolationError);
  }
});

test('run environment is constructed from scratch with only essentials, credentials, and activation env', () => {
  withTemp(root => {
    const env = buildArenaRunEnvironment({
      ...environmentInput(root),
      activationEnv: { ARENA_FIXTURE: 'on' },
    });
    assert.equal(env.HOME, join(root, 'home'));
    assert.equal(env.TZ, 'UTC');
    assert.equal(
      env.PATH,
      [join(root, 'toolchain', 'bin'), join(root, 'git', 'bin')].join(delimiter)
    );
    assert.equal(env.HOST_RUNTIME, 'secret-value');
    assert.equal(env.ARENA_FIXTURE, 'on');
    assert.equal(env.UNRELATED, undefined);
    assert.deepEqual(arenaAdapterSecrets({ credentialEnv: ['HOST_RUNTIME'], parentEnv: env }), [
      { name: 'HOST_RUNTIME', value: 'secret-value' },
    ]);
    const treatmentPath = [
      join(root, 'treatment', 'bin'),
      ...environmentInput(root).toolchainPaths,
    ].join(delimiter);
    const envWithTreatmentPath = buildArenaRunEnvironment({
      ...environmentInput(root),
      activationEnv: { PATH: treatmentPath },
    });
    assert.equal(envWithTreatmentPath.PATH, treatmentPath);
  });
});

test('run environment rejects missing credentials and activation rebinding', () => {
  withTemp(root => {
    assert.throws(
      () => buildArenaRunEnvironment({ ...environmentInput(root), parentEnv: {} }),
      /declared credential variable/
    );
    assert.throws(
      () => buildArenaRunEnvironment({ ...environmentInput(root), credentialEnv: ['PATH'] }),
      error =>
        error instanceof ArenaIsolationError &&
        error.issues.some(
          row =>
            row.path === 'credentialEnv.PATH' &&
            row.message === 'credentials must not rebind runner-controlled environment'
        )
    );
    assert.throws(
      () =>
        buildArenaRunEnvironment({
          ...environmentInput(root),
          activationEnv: { PATH: join(root, 'treatment', 'bin') },
        }),
      /must retain every manifested toolchain entry/
    );
    assert.throws(
      () =>
        buildArenaRunEnvironment({
          ...environmentInput(root),
          activationEnv: { XDG_CACHE_HOME: '/shared' },
        }),
      /may not rebind isolation/
    );
    assert.throws(
      () =>
        buildArenaRunEnvironment({
          ...environmentInput(root),
          activationEnv: { HOST_RUNTIME: 'replacement' },
        }),
      /must not replace adapter credential/
    );
  });
});

test('network eligibility requires explicit host support for the frozen enforcement', () => {
  const policy = { mode: 'offline' as const, enforcement: 'host-netns-v1' };
  assert.deepEqual(
    arenaNetworkEligibilityIssues({ policy, supportedEnforcements: ['host-netns-v1'] }),
    []
  );
  const issues = arenaNetworkEligibilityIssues({ policy, supportedEnforcements: [] });
  assert.match(issues[0]?.message ?? '', /does not support frozen enforcement/);
});

function assertWindowsBareExecutable(input: {
  root: string;
  directoryName: string;
  fileName: string;
  pathExtensions: readonly string[];
}): void {
  const toolchain = join(input.root, input.directoryName);
  mkdirSync(toolchain);
  writeFileSync(join(toolchain, input.fileName), '');
  assert.deepEqual(
    arenaBareEligibilityIssues({
      pathValue: `missing;${toolchain}`,
      provisionedFiles: [],
      platform: 'win32',
      pathExtensions: input.pathExtensions,
    }),
    [{ path: 'PATH.1', message: 'bare cells must not expose a bro executable' }]
  );
}

test('bare eligibility rejects bro executables and bro-specific provisioning only', () => {
  withTemp(root => {
    const cleanToolchain = join(root, 'clean');
    const broToolchain = join(root, 'with-bro');
    mkdirSync(cleanToolchain, { recursive: true });
    mkdirSync(broToolchain, { recursive: true });
    writeFileSync(join(broToolchain, process.platform === 'win32' ? 'bro.exe' : 'bro'), '');
    assert.deepEqual(
      arenaBareEligibilityIssues({
        pathValue: cleanToolchain,
        provisionedFiles: ['.agent/host.md'],
      }),
      []
    );
    const issues = arenaBareEligibilityIssues({
      pathValue: [cleanToolchain, broToolchain].join(delimiter),
      provisionedFiles: ['.bro/hooks/run.sh', 'bro.config.json'],
    });
    assert.deepEqual(issues, [
      {
        path: '.bro/hooks/run.sh',
        message: 'bare cells must not provision bro config, hooks, or instructions',
      },
      { path: 'PATH.1', message: 'bare cells must not expose a bro executable' },
      {
        path: 'bro.config.json',
        message: 'bare cells must not provision bro config, hooks, or instructions',
      },
    ]);
    assertWindowsBareExecutable({
      root,
      directoryName: 'com-toolchain',
      fileName: 'bro.com',
      pathExtensions: ['.COM'],
    });
    assertWindowsBareExecutable({
      root,
      directoryName: 'exe-toolchain',
      fileName: 'bro.exe',
      pathExtensions: ['.CPL'],
    });
    assertWindowsBareExecutable({
      root,
      directoryName: 'pif-toolchain',
      fileName: 'bro.pif',
      pathExtensions: ['.PIF'],
    });
  });
});

test('run layout is append-only and task/run-spec preparation preserves exact bytes', () => {
  withTemp(root => {
    const runRoot = join(root, 'runs', 'run-a');
    mkdirSync(join(root, 'runs'), { recursive: true });
    const layout = createArenaRunLayout(runRoot);
    assert.throws(() => createArenaRunLayout(runRoot));
    const source = join(root, 'task-source');
    mkdirSync(source);
    writeFileSync(join(source, 'prompt.md'), 'prompt bytes\u0000\n');
    writeFileSync(join(source, 'criteria.json'), '{"required":true}\n');
    copyArenaTaskPackage({ sourceDir: source, taskDir: layout.taskDir });
    assert.equal(readFileSync(join(layout.taskDir, 'prompt.md'), 'utf8'), 'prompt bytes\u0000\n');
    assert.equal(
      readFileSync(join(layout.taskDir, 'criteria.json'), 'utf8'),
      '{"required":true}\n'
    );
    writeArenaRunSpecFile({ inputDir: layout.inputDir, spec: runSpec(root) });
    assert.throws(
      () => writeArenaRunSpecFile({ inputDir: layout.inputDir, spec: runSpec(root) }),
      /append-only/
    );
    assertArenaEmptyOutput(layout.outputDir);
    writeFileSync(join(layout.outputDir, 'result.json'), '{}');
    assert.throws(() => assertArenaEmptyOutput(layout.outputDir), /must be empty/);
    const written = JSON.parse(
      readFileSync(join(layout.inputDir, 'run-spec.json'), 'utf8')
    ) as unknown;
    assert.deepEqual(parseArenaRunSpec(written), runSpec(root));
  });
});

function initGitRepo(root: string): { source: string; revision: string } {
  const source = join(root, 'source');
  mkdirSync(source, { recursive: true });
  execFileSync('git', ['init', '--quiet', source]);
  writeFileSync(join(source, 'file.txt'), 'canonical\n');
  execFileSync('git', ['-C', source, 'add', 'file.txt']);
  execFileSync('git', [
    '-C',
    source,
    '-c',
    'user.name=arena-test',
    '-c',
    'user.email=arena@example.com',
    'commit',
    '--quiet',
    '-m',
    'canonical',
  ]);
  const revision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  return { source, revision };
}

function installAmbientGitHook(root: string, pawned: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const hooks = join(root, 'ambient-hooks');
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, 'post-checkout'),
    `#!/bin/sh\nprintf x > '${pawned.replaceAll("'", "'\\''")}'\n`
  );
  chmodSync(join(hooks, 'post-checkout'), 0o755);
  return hooks;
}

function assertDetachedIndependentClone(input: {
  source: string;
  workspace: string;
  revision: string;
}): void {
  assert.equal(existsSync(join(input.workspace, '.git', 'objects', 'info', 'alternates')), false);
  if (process.platform !== 'win32') {
    const objectName = `${input.revision.slice(0, 2)}/${input.revision.slice(2)}`;
    assert.notEqual(
      statSync(join(input.source, '.git', 'objects', objectName)).ino,
      statSync(join(input.workspace, '.git', 'objects', objectName)).ino
    );
  }
  assert.equal(readFileSync(join(input.workspace, 'file.txt'), 'utf8'), 'canonical\n');
  const head = execFileSync('git', ['-C', input.workspace, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(head, input.revision);
  const branch = execFileSync('git', ['-C', input.workspace, 'branch', '--show-current'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(branch, '');
}

function assertCloneRejectsOccupiedTargets(input: {
  source: string;
  runRoot: string;
  revision: string;
}): void {
  assert.throws(() =>
    cloneArenaWorkspace({
      sourceDir: input.source,
      workspaceDir: join(input.runRoot, 'other'),
      revision: REVISION_ZERO,
    })
  );
  mkdirSync(join(input.runRoot, 'occupied'));
  assert.throws(
    () =>
      cloneArenaWorkspace({
        sourceDir: input.source,
        workspaceDir: join(input.runRoot, 'occupied'),
        revision: input.revision,
      }),
    error =>
      error instanceof ArenaIsolationError &&
      error.issues.some(
        row =>
          row.path === 'workspace' &&
          row.message === 'clone target must be absent before the independent clone is created'
      )
  );
  if (process.platform !== 'win32') {
    symlinkSync(input.source, join(input.runRoot, 'linked-target'), 'dir');
    assert.throws(
      () =>
        cloneArenaWorkspace({
          sourceDir: input.source,
          workspaceDir: join(input.runRoot, 'linked-target'),
          revision: input.revision,
        }),
      ArenaIsolationError
    );
  }
}

test('workspace clone is detached at the pinned revision with an independent object store', () => {
  withTemp(root => {
    const { source, revision } = initGitRepo(root);
    const runRoot = join(root, 'run');
    mkdirSync(runRoot);
    const workspace = join(runRoot, 'workspace');
    const priorCount = process.env.GIT_CONFIG_COUNT;
    const priorKey = process.env.GIT_CONFIG_KEY_0;
    const priorValue = process.env.GIT_CONFIG_VALUE_0;
    const pawned = join(root, 'ambient-hook-ran');
    const hooks = installAmbientGitHook(root, pawned);
    if (hooks !== undefined) {
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath';
      process.env.GIT_CONFIG_VALUE_0 = hooks;
    }
    try {
      cloneArenaWorkspace({ sourceDir: source, workspaceDir: workspace, revision });
    } finally {
      for (const [name, value] of [
        ['GIT_CONFIG_COUNT', priorCount],
        ['GIT_CONFIG_KEY_0', priorKey],
        ['GIT_CONFIG_VALUE_0', priorValue],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    }
    assert.equal(existsSync(pawned), false);
    assertDetachedIndependentClone({ source, workspace, revision });
    assertCloneRejectsOccupiedTargets({ source, runRoot, revision });
  });
});

test('workspace clone canonicalizes a symlinked run-root parent consistently', {
  skip: process.platform === 'win32',
}, () => {
  withTemp(root => {
    const { source, revision } = initGitRepo(root);
    const realRunRoot = join(root, 'real-run');
    mkdirSync(realRunRoot);
    const linkedRunRoot = join(root, 'linked-run');
    symlinkSync(realRunRoot, linkedRunRoot, 'dir');
    const workspace = join(linkedRunRoot, 'workspace');
    cloneArenaWorkspace({ sourceDir: source, workspaceDir: workspace, revision });
    assert.equal(readFileSync(join(workspace, 'file.txt'), 'utf8'), 'canonical\n');
  });
});

test('prepareArenaAdapterRun composes clone, exact task input, immutable spec, and empty output', () => {
  withTemp(root => {
    const { source, revision } = initGitRepo(root);
    const taskSource = join(root, 'task-source');
    mkdirSync(taskSource);
    writeFileSync(join(taskSource, 'prompt.md'), 'byte-prompt\n');
    writeFileSync(join(taskSource, 'criteria.json'), '{"checks":[]}\n');
    mkdirSync(join(root, 'runs'));
    const runRoot = join(root, 'runs', 'run-a');
    const spec = runSpec(root);
    spec.revision = revision;
    spec.paths = {
      input: join(runRoot, 'input'),
      workspace: join(runRoot, 'workspace'),
      output: join(runRoot, 'output'),
    };
    const layout = prepareArenaAdapterRun({
      runRoot,
      sourceDir: source,
      revision,
      taskSourceDir: taskSource,
      spec,
    });
    assert.equal(readFileSync(join(layout.taskDir, 'prompt.md'), 'utf8'), 'byte-prompt\n');
    assert.equal(readFileSync(join(layout.workspaceDir, 'file.txt'), 'utf8'), 'canonical\n');
    assert.deepEqual(
      parseArenaRunSpec(JSON.parse(readFileSync(join(layout.inputDir, 'run-spec.json'), 'utf8'))),
      spec
    );
    const badRoot = join(root, 'runs', 'run-b');
    assert.throws(
      () =>
        prepareArenaAdapterRun({
          runRoot: badRoot,
          sourceDir: source,
          revision,
          taskSourceDir: taskSource,
          spec,
        }),
      /run spec paths/
    );
    assert.equal(existsSync(badRoot), false);
  });
});

const ACTIVATION_SCRIPT = `#!/bin/sh
workspace=''
home=''
output=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --workspace) workspace="$2"; shift 2 ;;
    --home) home="$2"; shift 2 ;;
    --output) output="$2"; shift 2 ;;
    --host-kind) shift 2 ;;
    activate) shift ;;
    *) shift ;;
  esac
done
printf 'activated\\n' > "$workspace/activated.txt"
cat > "$output/activation.json" <<'JSON'
{
  "schemaVersion": 1,
  "filesWritten": [{ "root": "workspace", "path": "activated.txt" }],
  "env": { "ARENA_FIXTURE": "on" },
  "integrations": ["fixture"],
  "diagnostics": []
}
JSON
`;

test('treatment activation executes the fixed transparent command and validates declared writes', {
  skip: process.platform === 'win32',
}, async () => {
  await withTempAsync(async root => {
    const treatment = join(root, 'treatment');
    mkdirSync(join(treatment, 'bin'), { recursive: true });
    writeFileSync(
      join(treatment, 'arena-treatment.json'),
      JSON.stringify({
        schemaVersion: 1,
        arm: 'plugin-under-test',
        coreArtifactSha256: SHA,
        pluginArtifactSha256: OTHER_SHA,
        supportedAdapterKinds: ['codex'],
      })
    );
    const launcher = join(treatment, 'bin', 'arena-treatment');
    writeFileSync(launcher, ACTIVATION_SCRIPT);
    chmodSync(launcher, 0o755);
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    const output = join(root, 'activation');
    mkdirSync(workspace);
    execFileSync('git', ['init', '-q', workspace]);
    execFileSync('git', [
      '-C',
      workspace,
      '-c',
      'user.name=arena-test',
      '-c',
      'user.email=arena@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'baseline',
    ]);
    mkdirSync(home);
    mkdirSync(output);
    const activation = await activateArenaTreatment({
      treatmentRoot: treatment,
      workspaceDir: workspace,
      homeDir: home,
      hostKind: 'codex',
      outputDir: output,
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: 5_000,
      secrets: [],
    });
    assert.equal(activation.env.ARENA_FIXTURE, 'on');
    assert.equal(readFileSync(join(workspace, 'activated.txt'), 'utf8'), 'activated\n');
    assert.deepEqual(readArenaTreatmentActivation(join(output, ARENA_ACTIVATION_FILE)), activation);

    const badTreatment = join(root, 'bad-treatment');
    mkdirSync(join(badTreatment, 'bin'), { recursive: true });
    writeFileSync(
      join(badTreatment, 'arena-treatment.json'),
      readFileSync(join(treatment, 'arena-treatment.json'))
    );
    const badLauncher = join(badTreatment, 'bin', 'arena-treatment');
    writeFileSync(
      badLauncher,
      `${ACTIVATION_SCRIPT}\nprintf 'x\\n' > "$home/undeclared"\nprintf 'x\\n' > "$workspace/ignored.txt"\nprintf 'super-secret-value\\n' >> "$workspace/activated.txt"\n`
    );
    chmodSync(badLauncher, 0o755);
    const badWorkspace = join(root, 'bad-workspace');
    const badHome = join(root, 'bad-home');
    const badOutput = join(root, 'bad-activation');
    mkdirSync(badWorkspace);
    execFileSync('git', ['init', '-q', badWorkspace]);
    writeFileSync(join(badWorkspace, '.gitignore'), 'ignored.txt\n');
    execFileSync('git', ['-C', badWorkspace, 'add', '.gitignore']);
    execFileSync('git', [
      '-C',
      badWorkspace,
      '-c',
      'user.name=arena-test',
      '-c',
      'user.email=arena@example.invalid',
      'commit',
      '-qm',
      'baseline',
    ]);
    mkdirSync(badHome);
    mkdirSync(badOutput);
    await assert.rejects(
      activateArenaTreatment({
        treatmentRoot: badTreatment,
        workspaceDir: badWorkspace,
        homeDir: badHome,
        hostKind: 'codex',
        outputDir: badOutput,
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 5_000,
        secrets: [],
      }),
      error =>
        error instanceof ArenaIsolationError &&
        error.issues.some(
          row =>
            row.path === 'workspace/ignored.txt' &&
            row.message === 'activation write was not declared in filesWritten'
        ) &&
        error.issues.some(
          row =>
            row.path === 'home/undeclared' &&
            row.message === 'activation write was not declared in filesWritten'
        )
    );

    const secretWorkspace = join(root, 'secret-workspace');
    const secretHome = join(root, 'secret-home');
    const secretOutput = join(root, 'secret-activation');
    mkdirSync(secretWorkspace);
    execFileSync('git', ['init', '-q', secretWorkspace]);
    execFileSync('git', [
      '-C',
      secretWorkspace,
      '-c',
      'user.name=arena-test',
      '-c',
      'user.email=arena@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'baseline',
    ]);
    mkdirSync(secretHome);
    mkdirSync(secretOutput);
    await assert.rejects(
      activateArenaTreatment({
        treatmentRoot: badTreatment,
        workspaceDir: secretWorkspace,
        homeDir: secretHome,
        hostKind: 'codex',
        outputDir: secretOutput,
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 5_000,
        secrets: [{ name: 'HOST_SPECIFIC_TOKEN', value: 'super-secret-value' }],
      }),
      error => error instanceof ArenaIsolationError && error.code === 'arena.secret_exposure'
    );

    const gitTreatment = join(root, 'git-treatment');
    mkdirSync(join(gitTreatment, 'bin'), { recursive: true });
    writeFileSync(
      join(gitTreatment, 'arena-treatment.json'),
      readFileSync(join(treatment, 'arena-treatment.json'))
    );
    const gitLauncher = join(gitTreatment, 'bin', 'arena-treatment');
    writeFileSync(
      gitLauncher,
      `${ACTIVATION_SCRIPT}\ngit -C "$workspace" config arena.activation mutated\n`
    );
    chmodSync(gitLauncher, 0o755);
    const gitWorkspace = join(root, 'git-workspace');
    const gitHome = join(root, 'git-home');
    const gitOutput = join(root, 'git-activation');
    mkdirSync(gitWorkspace);
    execFileSync('git', ['init', '-q', gitWorkspace]);
    execFileSync('git', [
      '-C',
      gitWorkspace,
      '-c',
      'user.name=arena-test',
      '-c',
      'user.email=arena@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'baseline',
    ]);
    mkdirSync(gitHome);
    mkdirSync(gitOutput);
    await assert.rejects(
      activateArenaTreatment({
        treatmentRoot: gitTreatment,
        workspaceDir: gitWorkspace,
        homeDir: gitHome,
        hostKind: 'codex',
        outputDir: gitOutput,
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 5_000,
        secrets: [],
      }),
      error =>
        error instanceof ArenaIsolationError &&
        error.issues.some(
          row =>
            row.path === '.git/config' && row.message === 'activation must not mutate git metadata'
        )
    );
  });
});

test('mergeEnvironmentLayers folds win32 case-insensitively and keeps posix exact names', () => {
  const win = mergeEnvironmentLayers('win32', { PATH: '/base' }, { Path: '/treatment' });
  assert.deepEqual(Object.keys(win), ['Path']);
  assert.equal(win.Path, '/treatment');
  const posix = mergeEnvironmentLayers('linux', { PATH: '/base' }, { Path: '/treatment' });
  assert.equal(posix.PATH, '/base');
  assert.equal(posix.Path, '/treatment');
  // `__proto__` is a valid environment name and must survive as a genuine
  // entry — object-literal accumulation would route it to the prototype setter.
  const input = Object.fromEntries([['__proto__', 'x']]) as NodeJS.ProcessEnv;
  const merged = mergeEnvironmentLayers('linux', input);
  assert.equal(Object.getOwnPropertyDescriptor(merged, '__proto__')?.value, 'x');
});
