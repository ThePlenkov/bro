/** `bro self dogfood` — run provisioning, the lazy status-advance to
 *  the analyst, and the report surface. The runner/analyst are scripted
 *  through a registered test connector — spawnStepAgent supplies the
 *  registry/claim mechanics, the connector scripts what "running the
 *  scenario" means (the analyst writes verdict.md where its prompt
 *  points). */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentNotFound, testGit } from '@broject/core';
import type { AgentInfo, SpawnSpec } from '@broject/core';
import { registerAgentConnector } from '../agent-connectors.ts';
import { listScenarios, pairedResultError, runDogfoodCommand } from './dogfood.ts';
import { capture, initRepo, installFakeBd, scrubEnv } from './testrepo.ts';
import { Ajv } from 'ajv';

// ambient repo/agent/store pins must not reach fixture git children
// or the code-under-test spawns — scrub once, restore after the file
after(scrubEnv());

const dogfood = (argv: string[]) => capture(() => runDogfoodCommand(argv));

/** Scripted backend: records spawn specs (the shape spawnStepAgent
 *  hands the connector — prompt is resolved TEXT, not a file),
 *  reports a controllable agent state per id, and — when the prompt
 *  is the analyst's — writes the verdict file the prompt names. */
function dogfoodConnector() {
  const spawned: SpawnSpec[] = [];
  const states = new Map<string, AgentInfo>();
  let seq = 0;
  const name = BACKEND;
  const conn = {
    name,
    spawn: (spec: SpawnSpec) => {
      spawned.push(spec);
      seq += 1;
      const isAnalyst = spec.prompt.includes('ANALYST of a bro dogfood run');
      const info: AgentInfo = {
        id: `${name}-${seq}`,
        molStep: spec.molStep,
        backend: name,
        state: 'running',
        worktree: spec.repoRoot,
      };
      if (isAnalyst) {
        const target = /verdict to (\S+)/.exec(spec.prompt)?.[1];
        if (target !== undefined) {
          writeFileSync(target, 'verdict: PASS\n- scenario accomplished its intent\n');
        }
        info.state = 'exited';
      }
      states.set(info.id, info);
      return Promise.resolve(info);
    },
    list: () => Promise.resolve({ agents: [...states.values()] }),
    status: (id: string) => {
      const info = states.get(id);
      if (info === undefined) {
        return Promise.reject(new AgentNotFound(id));
      }
      return Promise.resolve(info);
    },
    stop: (id: string) => {
      const info = states.get(id);
      if (info !== undefined) {
        info.state = 'stopped';
      }
      return Promise.resolve();
    },
    capabilities: () => ({ attach: false, respawn: true, supervisor: 'none' as const }),
  };
  return { conn, spawned, states };
}

function fixture() {
  const { root, main } = initRepo('bro-dogfood-');
  const { binDir, db } = installFakeBd(root, []);
  const prev = {
    cwd: process.cwd(),
    PATH: process.env.PATH ?? '',
    FAKE_BD_DB: process.env.FAKE_BD_DB,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  const unscrub = scrubEnv();
  process.env.PATH = `${binDir}:${prev.PATH}`;
  process.env.FAKE_BD_DB = db;
  // scratch repos land under $XDG_DATA_HOME/bro/dogfood — point XDG at
  // the fixture root so runs never touch the real share dir
  const xdg = join(root, 'xdg');
  process.env.XDG_DATA_HOME = xdg;
  process.chdir(main);
  mkdirSync(join(main, 'dogfood'));
  writeFileSync(
    join(main, 'dogfood', 'smoke.md'),
    '# smoke scenario\n\n1. run `bro status`\n\n## Assert\n\n- nothing broke\n'
  );
  return {
    root,
    main,
    xdg,
    restore() {
      // scratch repos live under the fixture's XDG root — reaped with
      // root itself; nothing extra to clean
      process.chdir(prev.cwd);
      process.env.PATH = prev.PATH;
      if (prev.FAKE_BD_DB === undefined) {
        delete process.env.FAKE_BD_DB;
      } else {
        process.env.FAKE_BD_DB = prev.FAKE_BD_DB;
      }
      if (prev.XDG_DATA_HOME === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = prev.XDG_DATA_HOME;
      }
      unscrub();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runsOf(main: string): string[] {
  const home = join(main, '.git', 'bro', 'dogfood');
  return existsSync(home) ? readdirSync(home).sort() : [];
}

function rdirOf(main: string): string {
  const runs = runsOf(main);
  assert.ok(runs.length > 0, 'expected at least one dogfood run');
  return join(main, '.git', 'bro', 'dogfood', runs[0]!);
}

function stateOf(rdir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(rdir, 'state.json'), 'utf8')) as Record<string, unknown>;
}

// wire payloads for the seeded-scenario tests — named so the call sites
// read as what the scenario carries, not how the bytes look
const CLAUDE_CLIENT_WIRING = '{"enabledPlugins":{},"apiKeyHelper":"x --port {{PORT}}"}';
// the scripted backend's wire name — one constant, not 23 copies
const BACKEND = 'dogfood-test';

const SEEDED_SCENARIO_MD = '# seeded\n\n1. check files\n\n## Assert\n\n- files exist\n';
const S13_GIT_CONFIG_WITH_ORIGIN = '[remote "origin"]\n\turl = git@github.com:ThePlenkov/bro.git\n';

/** Write the `seeded` scenario with a `<name>.files/` payload (rel-path →
 *  content), run it, and return the scratch repo path. The payload shape
 *  is the test's input; the write/run/extract mechanics are shared. */
async function runSeeded(fx: { main: string }, payload: Record<string, string>): Promise<string> {
  writeFileSync(join(fx.main, 'dogfood', 'seeded.md'), SEEDED_SCENARIO_MD);
  for (const [rel, content] of Object.entries(payload)) {
    const p = join(fx.main, 'dogfood', 'seeded.files', rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  const r = await dogfood(['run', 'seeded', '--backend', BACKEND]);
  assert.equal(r.code, 0, r.err.join('\n'));
  return stateOf(rdirOf(fx.main)).repo as string;
}

describe('bro self dogfood', () => {
  test('scenarios lists committed dogfood/*.md', async () => {
    const fx = fixture();
    try {
      const r = await dogfood(['scenarios']);
      assert.equal(r.code, 0);
      assert.deepEqual(r.out, ['smoke']);
      assert.deepEqual(listScenarios(fx.main), ['smoke']);
    } finally {
      fx.restore();
    }
  });

  test('run provisions a scratch repo, spawns the runner, records state', async () => {
    const fx = fixture();
    const { conn, spawned } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      const r = await dogfood(['run', 'smoke', '--backend', BACKEND]);
      assert.equal(r.code, 0, r.err.join('\n'));
      const runs = runsOf(fx.main);
      assert.equal(runs.length, 1);
      const rdir = rdirOf(fx.main);
      const state = stateOf(rdir);
      assert.equal(state.phase, 'running');
      assert.equal(state.runnerBackend, BACKEND);
      // the scratch repo lives OUTSIDE the host tree with its own
      // git + beads stores — host claims/marks stay untouched
      const repo = state.repo as string;
      assert.ok(repo.startsWith(join(fx.xdg, 'bro', 'dogfood')));
      assert.ok(existsSync(join(repo, '.git')));
      assert.ok(existsSync(join(repo, '.beads')));
      // SDD is armed — a scenario describing the gate must not narrate
      // a hook that cannot fire; committed so the runner starts clean
      const cfg = JSON.parse(readFileSync(join(repo, 'bro.config.json'), 'utf8')) as {
        sdd?: { mode?: string };
      };
      assert.equal(cfg.sdd?.mode, 'gate');
      assert.match(testGit(['-C', repo, 'ls-files'], { encoding: 'utf8' }), /^bro\.config\.json$/m);
      // the spawn went through the registry path: repoRoot = scratch,
      // prompt text = the wrapped runner prompt, beadsDir = scratch store
      const spec = spawned[0]!;
      assert.equal(spec.repoRoot, repo);
      assert.equal(spec.beadsDir, join(repo, '.beads'));
      assert.match(spec.prompt, /RUNNER of a bro dogfood scenario/);
      assert.match(spec.prompt, /run `bro status`/);
      assert.match(r.out[0]!, new RegExp(`dogfood run ${runs[0]}`));
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('run copies <name>.files/ into the scratch repo, committed', async () => {
    const fx = fixture();
    const { conn } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      // a scenario carrying client wiring — .claude/settings.local.json
      // is what a claude runner needs present before its first turn
      const repo = await runSeeded(fx, { '.claude/settings.local.json': CLAUDE_CLIENT_WIRING });
      assert.ok(existsSync(join(repo, '.claude', 'settings.local.json')));
      // {{PORT}} lands substituted — the per-run port is what keeps a
      // stale listener from squatting the next run's slot
      const seeded = JSON.parse(
        readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')
      ) as { apiKeyHelper: string };
      assert.match(seeded.apiKeyHelper, /--port \d+$/);
      // committed, not just present — the runner starts from a clean
      // tree or the dirty-worktree stop-gate probe trips
      assert.match(
        testGit(['-C', repo, 'ls-files'], { encoding: 'utf8' }),
        /^\.claude\/settings\.local\.json$/m
      );
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('bro-jajlu: a payload .git never lands and the scratch carries no remote', async () => {
    const fx = fixture();
    const { conn } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      // the S13 vector — a scenario whose .files payload carries a git
      // store with a real origin; one `bro watch` inside such a scratch
      // sweeps debt labels onto live PRs
      const repo = await runSeeded(fx, { '.git/config': S13_GIT_CONFIG_WITH_ORIGIN });
      // the payload's git store never lands — the scratch's own .git is
      // the only one, and it carries no remote at all
      assert.equal(
        testGit(['-C', repo, 'remote'], { encoding: 'utf8' }).trim(),
        '',
        'scratch repo must not carry a remote'
      );
      assert.ok(!readFileSync(join(repo, '.git', 'config'), 'utf8').includes('ThePlenkov'));
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('run --provider pins the worker engine on runner and analyst spawns', async () => {
    const fx = fixture();
    const { conn, spawned, states } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      writeFileSync(
        join(fx.main, 'bro.config.json'),
        JSON.stringify({ providers: { p1: { type: 'cli', command: 'p1-cmd' } } })
      );
      const r = await dogfood(['run', 'smoke', '--backend', BACKEND, '--provider', 'p1']);
      assert.equal(r.code, 0, r.err.join('\n'));
      const rdir = rdirOf(fx.main);
      assert.equal(stateOf(rdir).provider, 'p1');
      assert.equal(spawned[0]!.provider, 'p1');
      // terminal runner → lazy advance: the analyst rides the same pin
      states.get('dogfood-test-1')!.state = 'exited';
      const s = await dogfood(['status']);
      assert.equal(s.code, 0);
      assert.equal(spawned.length, 2);
      assert.equal(spawned[1]!.provider, 'p1');
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('the scratch payload providers.<name> override host config at spawn', async () => {
    const fx = fixture();
    const { conn, spawned } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      // host config wires p9 one way; the payload's local.json carries
      // the scenario's own spawn env — the scratch layer must win or
      // the runner launches on ambient user setup instead
      writeFileSync(
        join(fx.main, 'bro.config.json'),
        JSON.stringify({ providers: { p9: { type: 'cli', command: 'host-p9 {promptFile}' } } })
      );
      writeFileSync(
        join(fx.main, 'dogfood', 'wired.md'),
        '# wired\n\n1. check\n\n## Assert\n\n- ok\n'
      );
      mkdirSync(join(fx.main, 'dogfood', 'wired.files'), { recursive: true });
      writeFileSync(
        join(fx.main, 'dogfood', 'wired.files', 'bro.config.local.json'),
        // command-only override — the entry's type must survive from
        // the host layer or the merged provider fails to resolve
        JSON.stringify({ providers: { p9: { command: 'scratch-p9 {promptFile}' } } })
      );
      const r = await dogfood(['run', 'wired', '--backend', BACKEND, '--provider', 'p9']);
      assert.equal(r.code, 0, r.err.join('\n'));
      const worker = spawned[0]!.worker;
      assert.ok(worker?.kind === 'template');
      assert.match(worker.command, /scratch-p9/);
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('a codex-* scenario pins providers.codex without a flag', async () => {
    const fx = fixture();
    const { conn, spawned } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      writeFileSync(
        join(fx.main, 'bro.config.json'),
        JSON.stringify({ providers: { codex: { type: 'cli', command: 'codex-run {promptFile}' } } })
      );
      writeFileSync(
        join(fx.main, 'dogfood', 'codex-mini.md'),
        '# codex mini\n\n1. check\n\n## Assert\n\n- ok\n'
      );
      const r = await dogfood(['run', 'codex-mini', '--backend', BACKEND]);
      assert.equal(r.code, 0, r.err.join('\n'));
      // the name prefix selected the provider — unflagged codex-*
      // must not silently resolve the host default lane
      assert.equal(spawned[0]!.provider, 'codex');
      assert.equal(stateOf(rdirOf(fx.main)).provider, 'codex');
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('status stays running while the runner is live', async () => {
    const fx = fixture();
    const { conn } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      await dogfood(['run', 'smoke', '--backend', BACKEND]);
      const r = await dogfood(['status']);
      assert.equal(r.code, 0);
      const state = stateOf(rdirOf(fx.main));
      assert.equal(state.phase, 'running');
      assert.equal(state.analystAgent, undefined);
      assert.match(r.out.join('\n'), /runner dogfood-test-1 running/);
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('status lazily spawns the analyst on a terminal runner, verdict closes the run', async () => {
    const fx = fixture();
    const { conn, spawned, states } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      await dogfood(['run', 'smoke', '--backend', BACKEND]);
      states.get('dogfood-test-1')!.state = 'exited';
      const rdir = rdirOf(fx.main);
      // first status: runner reads terminal → analyst spawns (its own
      // scripted spawn writes verdict.md)
      const r = await dogfood(['status']);
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.equal(spawned.length, 2);
      assert.match(spawned[1]!.prompt, /ANALYST of a bro dogfood run/);
      assert.ok(spawned[1]!.prompt.includes(rdir));
      // the verdict file landed — a second status closes the phase
      await dogfood(['status']);
      const state = stateOf(rdir);
      assert.equal(state.phase, 'done');
      assert.match(readFileSync(join(rdir, 'verdict.md'), 'utf8'), /verdict: PASS/);
      const rep = await dogfood(['report', runsOf(fx.main)[0]!]);
      assert.equal(rep.code, 0);
      assert.match(rep.out.join('\n'), /verdict: PASS/);
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('--analyst none ends the run at runner exit', async () => {
    const fx = fixture();
    const { conn, spawned, states } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      await dogfood(['run', 'smoke', '--backend', BACKEND, '--analyst', 'none']);
      states.get('dogfood-test-1')!.state = 'exited';
      await dogfood(['status']);
      const state = stateOf(rdirOf(fx.main));
      assert.equal(state.phase, 'done');
      assert.equal(spawned.length, 1);
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('report before the verdict points at the transcript', async () => {
    const fx = fixture();
    const { conn } = dogfoodConnector();
    const dispose = registerAgentConnector(BACKEND, () => conn);
    try {
      await dogfood(['run', 'smoke', '--backend', BACKEND]);
      const r = await dogfood(['report', runsOf(fx.main)[0]!]);
      assert.equal(r.code, 0);
      assert.match(r.out.join('\n'), /no verdict yet/);
      assert.match(r.out.join('\n'), /runner: dogfood-test-1/);
    } finally {
      dispose?.();
      fx.restore();
    }
  });

  test('run refuses a worker session', async () => {
    const fx = fixture();
    try {
      process.env.BRO_AGENT_ID = 'worker-1';
      const r = await dogfood(['run', 'smoke', '--backend', BACKEND]);
      assert.equal(r.code, 1);
      assert.match(r.err.join('\n'), /orchestrator-only/);
      assert.equal(runsOf(fx.main).length, 0);
    } finally {
      delete process.env.BRO_AGENT_ID;
      fx.restore();
    }
  });

  // --- committed scenario payloads -----------------------------------------
  // The committed dogfood/<name>.files/ trees are real provisioning —
  // a malformed one dies at run time on a real client. Validate shape
  // here; the live client proof stays the dogfood run itself.

  // the repo root by the dogfood/ sentinel, not a fixed ..-count — a
  // file move must fail loudly here, not silently retarget asserts
  const repoRoot = (() => {
    let d = import.meta.dirname;
    while (!existsSync(join(d, 'dogfood')) && dirname(d) !== d) {
      d = dirname(d);
    }
    assert.ok(existsSync(join(d, 'dogfood')), 'repo root not found — no dogfood/ up-tree');
    return d;
  })();

  test('codex-plugin.files carries valid codex + serve wiring', () => {
    const files = join(repoRoot, 'dogfood', 'codex-plugin.files');
    assert.ok(existsSync(files), 'codex-plugin.files missing');
    // the codex user config — CODEX_HOME targets this dir at spawn,
    // so it loads as the trusted user layer
    const toml = readFileSync(join(files, '.codex', 'config.toml'), 'utf8');
    assert.match(toml, /model_provider\s*=\s*"bro"/);
    assert.match(toml, /wire_api\s*=\s*"responses"/);
    assert.match(toml, /env_key\s*=\s*"BRO_SERVE_TOKEN"/);
    assert.match(toml, /base_url\s*=\s*"http:\/\/127\.0\.0\.1:\{\{PORT\}\}\/v1"/);
    // the bro side — the acp backend the conductor serves + the
    // codex spawn template exporting the token env_key names
    const cfg = JSON.parse(readFileSync(join(files, 'bro.config.local.json'), 'utf8')) as {
      serve?: { backend?: string };
      providers?: Record<string, { type?: string; command?: string }>;
    };
    const backend = cfg.serve?.backend ?? '';
    assert.ok(backend !== '', 'serve.backend missing');
    assert.ok(cfg.providers?.[backend]?.type === 'acp', `provider ${backend} must be acp`);
    const codex = cfg.providers?.codex?.command ?? '';
    assert.match(codex, /CODEX_HOME=\$PWD\/.codex/);
    assert.match(codex, /BRO_SERVE_TOKEN=\$\(.*bro serve ensure --port \{\{PORT\}\}\)/);
    assert.match(codex, /codex exec .*\{promptFile\}/);
    // the port codex dials is the port ensure answers — the same
    // {{PORT}} marker in both, resolved to the run's allocation
    const tomlPort = toml.match(/127\.0\.0\.1:(\{\{PORT\}\}|\d+)\/v1/)?.[1];
    const cmdPort = codex.match(/ensure --port (\{\{PORT\}\}|\d+)/)?.[1];
    assert.equal(tomlPort, cmdPort, 'config.toml port ≠ ensure port');
    // the scenario pins the openai dialect in its asserts
    const scenario = readFileSync(join(repoRoot, 'dogfood', 'codex-plugin.md'), 'utf8');
    assert.match(scenario, /\/v1\/responses/);
  });
});

// --- the committed scenario tree (bro-bvipw.3) ------------------------------
// The dogfood/ directory is the epic's agentic proof layer — every
// committed scenario must carry a valid .files payload for its client
// and the matrix index must not list itself as runnable.

describe('committed dogfood scenario tree', () => {
  // the repo root by the dogfood/ sentinel, not a fixed ..-count — a
  // file move must fail loudly here, not silently retarget asserts
  const repoRoot = (() => {
    let d = import.meta.dirname;
    while (!existsSync(join(d, 'dogfood')) && dirname(d) !== d) {
      d = dirname(d);
    }
    assert.ok(existsSync(join(d, 'dogfood')), 'repo root not found — no dogfood/ up-tree');
    return d;
  })();
  const dogfoodDir = join(repoRoot, 'dogfood');

  test('matrix.md is an index, never a scenario', async () => {
    assert.ok(existsSync(join(dogfoodDir, 'matrix.md')));
    assert.ok(!listScenarios(repoRoot).includes('matrix'));
    // and not runnable either — the listing filter alone would leave
    // `run matrix` launching the index as a scenario
    const r = await dogfood(['run', 'matrix', '--backend', BACKEND]);
    assert.notEqual(r.code, 0);
    assert.match(r.err.join('\n'), /index|not a scenario/);
  });

  test('every claude-* .files carries claude client wiring', () => {
    const claude = listScenarios(repoRoot).filter(s => s.startsWith('claude-'));
    assert.ok(claude.length > 0, 'no claude-* scenarios committed');
    for (const s of claude) {
      const files = join(dogfoodDir, `${s}.files`);
      assert.ok(existsSync(files), `${s}.files missing`);
      const settings = JSON.parse(
        readFileSync(join(files, '.claude', 'settings.local.json'), 'utf8')
      ) as { apiKeyHelper?: string; model?: string; env?: Record<string, string> };
      assert.match(settings.apiKeyHelper ?? '', /bro serve ensure --port \{\{PORT\}\}/);
      assert.match(settings.env?.ANTHROPIC_BASE_URL ?? '', /\{\{PORT\}\}/);
      const cfg = JSON.parse(readFileSync(join(files, 'bro.config.local.json'), 'utf8')) as {
        serve?: { backend?: string };
        providers?: Record<string, { type?: string }>;
      };
      const backend = cfg.serve?.backend ?? '';
      assert.ok(cfg.providers?.[backend]?.type === 'acp', `${s}: serve.backend not an acp entry`);
    }
  });

  test('every codex-* .files carries codex client wiring', () => {
    const codex = listScenarios(repoRoot).filter(s => s.startsWith('codex-'));
    assert.ok(codex.length > 0, 'no codex-* scenarios committed');
    for (const s of codex) {
      const files = join(dogfoodDir, `${s}.files`);
      assert.ok(existsSync(files), `${s}.files missing`);
      const toml = readFileSync(join(files, '.codex', 'config.toml'), 'utf8');
      assert.match(toml, /model_provider\s*=\s*"bro"/, `${s}: model_provider`);
      assert.match(toml, /wire_api\s*=\s*"responses"/, `${s}: wire_api`);
      assert.match(toml, /env_key\s*=\s*"BRO_SERVE_TOKEN"/, `${s}: env_key`);
      assert.match(toml, /127\.0\.0\.1:\{\{PORT\}\}\/v1/, `${s}: base_url port marker`);
      const cfg = JSON.parse(readFileSync(join(files, 'bro.config.local.json'), 'utf8')) as {
        providers?: Record<string, { command?: string }>;
      };
      const cmd = cfg.providers?.codex?.command ?? '';
      assert.match(cmd, /BRO_SERVE_TOKEN=\$\(.*ensure --port \{\{PORT\}\}\)/, `${s}: token export`);
    }
    // only codex-reasoning carries the effort pin — its matrix row's feature
    const effort = (name: string) =>
      readFileSync(join(dogfoodDir, `${name}.files`, '.codex', 'config.toml'), 'utf8');
    assert.match(effort('codex-reasoning'), /model_reasoning_effort\s*=\s*"high"/);
    assert.doesNotMatch(effort('codex-basics'), /model_reasoning_effort/);
  });

  test('every .files payload belongs to a committed scenario', () => {
    // a renamed or lost scenario must not strand its client wiring —
    // payload dirs and the scenario list agree or the tree fails
    const scenarios = listScenarios(repoRoot);
    for (const d of readdirSync(dogfoodDir)) {
      if (!d.endsWith('.files')) continue;
      const name = d.slice(0, -'.files'.length);
      assert.ok(scenarios.includes(name), `${d} orphaned — no ${name}.md scenario`);
    }
  });

  test('every scenario asserts its own dialect on the wire', () => {
    const scenarios = listScenarios(repoRoot);
    assert.ok(scenarios.length > 0, 'no scenarios committed');
    for (const s of scenarios) {
      const text = readFileSync(join(dogfoodDir, `${s}.md`), 'utf8');
      if (!existsSync(join(dogfoodDir, `${s}.files`))) {
        // a payload-free scenario drives no client through the wire —
        // core-workflow is client-agnostic, agt-* probe the hook
        // protocol stdin/stdout directly; there is no proxied dialect
        // to assert. The invariant is that they STAY payload-free: the
        // payload dir and the dialect assertion arrive together.
        continue;
      }
      const dialect = s.startsWith('codex-') ? '/v1/responses' : '/v1/messages';
      assert.ok(text.includes(dialect), `${s}: no ${dialect} assertion — the wire is the proof`);
    }
  });
});

describe('benchmark (bro-l8c4f.9)', () => {
  const repoRoot = (() => {
    let d = import.meta.dirname;
    while (!existsSync(join(d, 'dogfood')) && dirname(d) !== d) {
      d = dirname(d);
    }
    assert.ok(existsSync(join(d, 'dogfood')), 'repo root not found — no dogfood/ up-tree');
    return d;
  })();

  /** runBenchmarkCommand with exits and console captured — the
   *  dispatcher contract is CommandError, so the code rides the error
   *  and the message is what process.exit would have seen. */
  const invoke = async (args: string[]) => {
    const origExit = process.exit;
    const origErr = console.error;
    const origLog = console.log;
    const err: string[] = [];
    const out: string[] = [];
    console.error = (...a: unknown[]) => err.push(a.map(String).join(' '));
    console.log = (...a: unknown[]) => out.push(a.map(String).join(' '));
    process.exit = ((code?: number) => {
      throw Object.assign(new Error('exit'), { exitCode: code ?? 0 });
    }) as typeof process.exit;
    try {
      const { runBenchmarkCommand } = await import('./dogfood.ts');
      await runBenchmarkCommand(args);
      // returned without exiting — the command completed
      return { code: 0, out, err };
    } catch (e: any) {
      if (e?.name === 'CommandError' || e?.constructor?.name === 'CommandError') {
        if (e.message) err.push(String(e.message));
        return { code: typeof e.code === 'number' ? e.code : 1, out, err };
      }
      return { code: e?.exitCode ?? -1, out, err };
    } finally {
      process.exit = origExit;
      console.error = origErr;
      console.log = origLog;
    }
  };

  /** Plant the published corpus inside a fixture repo — the command
   *  resolves `dogfood/benchmark/corpus.json` under the repo toplevel. */
  const plantCorpus = (main: string): string => {
    const benchDir = join(main, 'dogfood', 'benchmark');
    mkdirSync(benchDir, { recursive: true });
    const corpusPath = join(benchDir, 'corpus.json');
    writeFileSync(
      corpusPath,
      readFileSync(join(repoRoot, 'dogfood', 'benchmark', 'corpus.json'), 'utf8')
    );
    return corpusPath;
  };

  /** A schema-valid paired-result row for the committed corpus — every
   *  declared metric present, override per case. */
  const validRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    taskId: 'bro-rw8z3',
    revision: 'fa0e8f13230ecc2f5b69fe0ae1d8292db65caa05',
    runId: 'run-1',
    variant: 'bro',
    model: 'claude',
    startedAt: '2026-11-24T00:00:00.000Z',
    finishedAt: '2026-11-24T00:20:00.000Z',
    timeToGreenMs: 1200000,
    humanInterventions: 0,
    controlPlaneCalls: 42,
    tokens: { input: 200000, output: 50000, cacheRead: 0, cacheWrite: 0 },
    duplicateWorkCount: 0,
    abandonedWorkCount: 0,
    mergedFindingsWithoutFollowup: 0,
    costUsd: 1.23,
    contextPeakTokens: 180000,
    toolCalls: 87,
    actRounds: 2,
    wallMs: 1210000,
    repeat: 1,
    outcome: 'pass',
    ...over,
  });

  test('corpus is published with pinned revisions and model/CI pins', () => {
    const corpus = JSON.parse(
      readFileSync(join(repoRoot, 'dogfood', 'benchmark', 'corpus.json'), 'utf8')
    ) as any;
    assert.equal(corpus.pinned, true);
    assert.ok(Array.isArray(corpus.tasks));
    assert.ok(corpus.tasks.length > 0);
    for (const t of corpus.tasks) {
      assert.ok(typeof t.taskId === 'string' && t.taskId.length > 0);
      assert.ok(typeof t.revision === 'string' && t.revision.length > 0);
      assert.ok(Array.isArray(t.models) && t.models.length > 0);
      assert.ok(t.ci && Array.isArray(t.ci.required));
    }
  });

  test('paired results JSONL schema is published with types and required rules', () => {
    const schema = JSON.parse(
      readFileSync(
        join(repoRoot, 'packages', 'cli', 'schemas', 'benchmark', 'paired-results.schema.json'),
        'utf8'
      )
    ) as any;
    const required = schema.required as string[];
    assert.ok(required.includes('taskId'));
    assert.ok(required.includes('variant'));
    assert.ok(required.includes('tokens'));
    assert.equal(schema.properties.variant.enum.includes('native'), true);
    assert.equal(schema.properties.variant.enum.includes('bro'), true);
    assert.equal(schema.properties.outcome.enum.includes('pass'), true);
    const tokens = schema.properties.tokens;
    assert.ok(Array.isArray(tokens.required));
    assert.ok(tokens.required.includes('input'));
    assert.ok(tokens.required.includes('output'));
    assert.ok(tokens.properties.input.type === 'integer');
  });

  test('benchmark run validates corpus and targets, then refuses fabricated rows', async () => {
    const fx = fixture();
    try {
      // the command resolves the corpus inside the CURRENT repo — the
      // fixture's toplevel is its own repo, so plant what each arm needs
      const benchDir = join(fx.main, 'dogfood', 'benchmark');
      // no corpus on disk → named, not an unhandled throw
      const missing = await invoke(['run']);
      assert.equal(missing.code, 1);
      assert.match(missing.err.join('\n'), /no benchmark corpus found/);
      // valid corpus → the honest refusal; nothing is written
      const corpusPath = plantCorpus(fx.main);
      const r = await invoke(['run']);
      assert.equal(r.code, 1, r.err.join('\n'));
      assert.match(r.err.join('\n'), /not implemented/);
      assert.ok(!existsSync(join(fx.main, '.evidence')), 'no fabricated evidence');
      // --targets is a targets document, never the corpus itself — the
      // corpus file has no top-level `targets`, so feeding it here dies
      const asCorpus = await invoke(['run', '--targets', corpusPath]);
      assert.equal(asCorpus.code, 1);
      assert.match(asCorpus.err.join('\n'), /invalid targets file/);
      const missingTargets = await invoke(['run', '--targets', join(benchDir, 'nope.json')]);
      assert.equal(missingTargets.code, 1);
      assert.match(missingTargets.err.join('\n'), /no targets file found/);
      // a real targets document passes validation — same refusal after
      const targetsPath = join(benchDir, 'targets.json');
      writeFileSync(targetsPath, JSON.stringify({ targets: { timeToGreenMs: 1 } }));
      const withTargets = await invoke(['run', '--targets', targetsPath]);
      assert.equal(withTargets.code, 1);
      assert.match(withTargets.err.join('\n'), /not implemented/);
      // malformed corpus JSON dies named, never crashes unhandled
      writeFileSync(corpusPath, '{nope');
      const bad = await invoke(['run']);
      assert.equal(bad.code, 1);
      assert.match(bad.err.join('\n'), /invalid benchmark corpus JSON/);
      // a task missing schema-required fields dies before any row could
      // be written — never a schema-invalid line reported as success
      writeFileSync(corpusPath, JSON.stringify({ tasks: [{ revision: 'abc' }] }));
      const noId = await invoke(['run']);
      assert.equal(noId.code, 1);
      assert.match(noId.err.join('\n'), /missing required taskId\/revision/);
    } finally {
      fx.restore();
    }
  });

  test('corpus carries >=5 history tasks, each a closed bead + merged PR pin', () => {
    const corpus = JSON.parse(
      readFileSync(join(repoRoot, 'dogfood', 'benchmark', 'corpus.json'), 'utf8')
    ) as any;
    const history = corpus.tasks.filter((t: any) => typeof t.pr === 'number');
    assert.ok(history.length >= 5, `expected >=5 history tasks, got ${history.length}`);
    for (const t of history) {
      // the pin triple is complete: bead id, merged PR + merge commit,
      // and the starting revision the run replays from
      assert.match(t.taskId, /^bro-/, `${t.taskId}: history tasks key off the bead`);
      assert.equal(t.bead, t.taskId);
      assert.match(t.mergeCommit, /^[0-9a-f]{40}$/, `${t.taskId}: mergeCommit pin`);
      assert.match(t.revision, /^[0-9a-f]{40}$/, `${t.taskId}: revision pin`);
      assert.notEqual(t.mergeCommit, t.revision);
      assert.ok(Array.isArray(t.successCriteria) && t.successCriteria.length > 0);
      const targets = t.targets;
      assert.ok(
        targets && typeof targets === 'object',
        `${t.taskId}: targets set before measurement`
      );
      for (const k of [
        'timeToGreenMs',
        'humanInterventions',
        'controlPlaneCalls',
        'duplicateWorkCount',
        'abandonedWorkCount',
        'mergedFindingsWithoutFollowup',
      ]) {
        assert.ok(Number.isInteger(targets[k]) && targets[k] >= 0, `${t.taskId}: targets.${k}`);
      }
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        assert.ok(
          Number.isInteger(targets.tokens?.[k]) && targets.tokens[k] >= 0,
          `${t.taskId}: targets.tokens.${k}`
        );
      }
    }
  });

  // --- schema fixtures (update 2026-11-08): the published draft-07 schema
  // and the runtime validator in dogfood.ts must agree fixture-for-fixture —
  // ajv stays test-only, the CLI validates hand-rolled.

  const compiled = () => {
    const schema = JSON.parse(
      readFileSync(
        join(repoRoot, 'packages', 'cli', 'schemas', 'benchmark', 'paired-results.schema.json'),
        'utf8'
      )
    ) as Record<string, unknown>;
    // strict:false — the date-time format annotation is documentation;
    // ajv-formats is not a dependency, so format checks stay off
    return new Ajv({ allErrors: true, strict: false }).compile(schema);
  };

  test('schema accepts bare/bro/native variants with all declared metrics', () => {
    const validate = compiled();
    for (const variant of ['bare', 'bro', 'native']) {
      const row = validRow({ variant });
      assert.equal(validate(row), true, `${variant}: ${JSON.stringify(validate.errors)}`);
      assert.equal(pairedResultError(row), null, `${variant}: runtime validator must accept`);
    }
  });

  test('schema rejects unknown fields and invalid ranges — both layers', () => {
    const validate = compiled();
    const invalid: Record<string, unknown>[] = [
      validRow({ variant: 'hosted' }),
      validRow({ outcome: 'flaky' }),
      validRow({ wallMs: -1 }),
      validRow({ actRounds: -1 }),
      validRow({ repeat: 0 }),
      validRow({ repeat: 1.5 }),
      validRow({ costUsd: -0.5 }),
      validRow({ costUsd: 'unknown' }),
      validRow({ toolCalls: 1.5 }),
      validRow({ contextPeakTokens: 'lots' }),
      validRow({ tokens: { input: 1, output: 2, cacheRead: 0 } }),
      validRow({ tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, bonus: 1 } }),
      { ...validRow(), surprise: true },
      { ...validRow(), runId: '' },
    ];
    for (const row of invalid) {
      assert.equal(validate(row), false, `schema must reject ${JSON.stringify(row)}`);
      assert.notEqual(
        pairedResultError(row),
        null,
        `runtime validator must reject ${JSON.stringify(row)}`
      );
    }
  });

  test('schema preserves explicit null costUsd — unknown is not 0', () => {
    const validate = compiled();
    const row = validRow({ costUsd: null });
    assert.equal(validate(row), true, JSON.stringify(validate.errors));
    assert.equal(pairedResultError(row), null);
    // a JSON round-trip keeps null null — the emit path cannot coerce it
    const round = JSON.parse(JSON.stringify(row)) as { costUsd: unknown };
    assert.equal(round.costUsd, null);
    // …while a MISSING costUsd key is a different verdict: required
    const missing = validRow();
    delete missing.costUsd;
    assert.equal(validate(missing), false);
    assert.notEqual(pairedResultError(missing), null);
  });

  test('run --record appends validated rows to the paired-results JSONL', async () => {
    const fx = fixture();
    try {
      plantCorpus(fx.main);
      const recordPath = join(fx.main, 'record.json');
      writeFileSync(
        recordPath,
        JSON.stringify([validRow({ costUsd: null }), validRow({ variant: 'bare', repeat: 2 })])
      );
      const r = await invoke(['run', '--record', recordPath]);
      assert.equal(r.code, 0, r.err.join('\n'));
      const out = join(fx.main, '.evidence', 'benchmark', 'paired-results.jsonl');
      const lines = readFileSync(out, 'utf8').trim().split('\n');
      assert.equal(lines.length, 2);
      const [first, second] = lines.map(l => JSON.parse(l) as Record<string, unknown>);
      assert.equal(first!.variant, 'bro');
      // the new metrics ride the emitted line — null cost survives
      assert.equal(first!.costUsd, null);
      assert.equal(first!.contextPeakTokens, 180000);
      assert.equal(first!.toolCalls, 87);
      assert.equal(first!.actRounds, 2);
      assert.equal(first!.wallMs, 1210000);
      assert.equal(second!.variant, 'bare');
      assert.equal(second!.repeat, 2);
      // a second record appends — the sink is the shared paired journal
      writeFileSync(recordPath, JSON.stringify(validRow({ variant: 'native', repeat: 3 })));
      const r2 = await invoke(['run', '--record', recordPath]);
      assert.equal(r2.code, 0, r2.err.join('\n'));
      assert.equal(readFileSync(out, 'utf8').trim().split('\n').length, 3);
      // --out overrides the default sink
      const custom = join(fx.main, 'elsewhere.jsonl');
      writeFileSync(recordPath, JSON.stringify(validRow()));
      const r3 = await invoke(['run', '--record', recordPath, '--out', custom]);
      assert.equal(r3.code, 0, r3.err.join('\n'));
      assert.equal(readFileSync(custom, 'utf8').trim().split('\n').length, 1);
    } finally {
      fx.restore();
    }
  });

  test('run --record rejects non-finite costUsd — Infinity must not stringify to null', async () => {
    const fx = fixture();
    try {
      plantCorpus(fx.main);
      const recordPath = join(fx.main, 'record.json');
      const out = join(fx.main, '.evidence', 'benchmark', 'paired-results.jsonl');
      // 1e400 parses to Infinity — without the finite check it would
      // serialize as null and silently become "unknown cost". The literal
      // must be raw JSON text: JSON.stringify(Infinity) emits null itself.
      const text = JSON.stringify(validRow()).replace('"costUsd":1.23', '"costUsd":1e400');
      assert.ok(text.includes('1e400'), 'fixture must carry the literal');
      writeFileSync(recordPath, text);
      const r = await invoke(['run', '--record', recordPath]);
      assert.equal(r.code, 1);
      assert.match(r.err.join('\n'), /costUsd/);
      assert.ok(!existsSync(out));
    } finally {
      fx.restore();
    }
  });

  test('run --record separates rows when the sink lacks a trailing newline', async () => {
    const fx = fixture();
    try {
      plantCorpus(fx.main);
      const recordPath = join(fx.main, 'record.json');
      const outDir = join(fx.main, '.evidence', 'benchmark');
      mkdirSync(outDir, { recursive: true });
      const out = join(outDir, 'paired-results.jsonl');
      // an existing sink whose last line has no newline — naive append
      // would fuse `}{` and corrupt both rows for line readers
      writeFileSync(out, '{"stale":true}');
      writeFileSync(recordPath, JSON.stringify(validRow()));
      const r = await invoke(['run', '--record', recordPath]);
      assert.equal(r.code, 0, r.err.join('\n'));
      const lines = readFileSync(out, 'utf8')
        .split('\n')
        .filter(l => l.length > 0);
      assert.equal(lines.length, 2);
      assert.deepEqual(JSON.parse(lines[0]!), { stale: true });
      assert.equal((JSON.parse(lines[1]!) as Record<string, unknown>).taskId, 'bro-rw8z3');
    } finally {
      fx.restore();
    }
  });

  test('run --record rejects off-schema rows and rows outside the corpus', async () => {
    const fx = fixture();
    try {
      plantCorpus(fx.main);
      const recordPath = join(fx.main, 'record.json');
      const out = join(fx.main, '.evidence', 'benchmark', 'paired-results.jsonl');
      // a schema violation dies named and appends nothing
      writeFileSync(recordPath, JSON.stringify(validRow({ repeat: 0 })));
      const bad = await invoke(['run', '--record', recordPath]);
      assert.equal(bad.code, 1);
      assert.match(bad.err.join('\n'), /invalid paired result row: repeat/);
      assert.ok(!existsSync(out));
      // a row tied to no corpus task is not a paired measurement
      writeFileSync(recordPath, JSON.stringify(validRow({ taskId: 'bro-nope0' })));
      const foreign = await invoke(['run', '--record', recordPath]);
      assert.equal(foreign.code, 1);
      assert.match(foreign.err.join('\n'), /not a corpus task/);
      // the revision pin is checked too — a row on another base fabricates the pair
      writeFileSync(recordPath, JSON.stringify(validRow({ revision: 'deadbeef' })));
      const drift = await invoke(['run', '--record', recordPath]);
      assert.equal(drift.code, 1);
      assert.match(drift.err.join('\n'), /revision must be the pinned/);
      assert.ok(!existsSync(out));
      // an unreadable record path dies named
      const gone = await invoke(['run', '--record', join(fx.main, 'nope.json')]);
      assert.equal(gone.code, 1);
      assert.match(gone.err.join('\n'), /cannot read benchmark record file/);
    } finally {
      fx.restore();
    }
  });
});
