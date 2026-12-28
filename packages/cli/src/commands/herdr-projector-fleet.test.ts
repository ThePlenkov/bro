import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, test } from 'node:test';
import { fleetStatusPath, readFleetState } from '@broject/herdr-kit';
import { projectFleet, type ProjectFleetScheduler } from './herdr-projector.ts';
import { callsOf, withEnv } from '../agent-connectors/herdr-fake.ts';

const H = 3_600_000;
const NOW = Date.now();

// These cases exercise Linux /proc, process-group, or Darwin path semantics
// whose parity is not established on macOS (bro-0204b). Keep the Linux contract
// explicit rather than reporting a false product failure on the macOS leg.
const macosParity = { skip: process.platform !== 'linux' };

const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) {
  fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + '\\n');
}
const s = JSON.parse(fs.readFileSync(process.env.FAKE_HERDR_SCENARIO, 'utf8'));
const delayEnd = Date.now() + Number(s.delayMs ?? 0);
while (Date.now() < delayEnd) {}
const verb = args.slice(0, 2).join(' ');
if (verb === 'workspace rename' && process.env.FAKE_HERDR_FAIL_RENAME) {
  console.error(JSON.stringify({ error: 'rename refused' }));
  process.exit(1);
}
if (verb === 'worktree list') {
  console.log(JSON.stringify({ result: { worktrees: s.worktrees ?? [] } }));
} else if (verb === 'workspace list') {
  console.log(JSON.stringify({ result: { workspaces: s.workspaces ?? [] } }));
} else if (verb === 'pane list') {
  const ws = args[args.indexOf('--workspace') + 1];
  console.log(
    JSON.stringify({
      result: { panes: (s.panes ?? []).filter(p => p.workspace_id === ws) },
    })
  );
} else if (verb === 'pane process-info') {
  const pane = args[args.indexOf('--pane') + 1];
  console.log(JSON.stringify({ result: (s.processInfo ?? {})[pane] }));
} else {
  console.log(JSON.stringify({ result: {} }));
}
`;

/** Bind env keys for one call — the projector reads them per call, so
 *  a fixture only needs them inside its window. Shared copy:
 *  agent-connectors/herdr-fake.ts. */

describe('projectFleet — a live pass over a fake herdr', () => {
  /** Root + a live claim marker — the cheap arm path: `.git/bro/work`
   *  inside the tree, ownerless and fresh (24h window). */
  const armedRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'proj-fleet-'));
    mkdirSync(join(root, '.git', 'bro'), { recursive: true });
    writeFileSync(join(root, '.git', 'bro', 'work'), 'session test\nb1\n');
    return root;
  };

  /** The `--seq` a call carried — per-source monotonic, so tests assert
   *  it numerically rather than against the pass instant. */
  const seqOf = (call: string[]): number => Number(call[call.indexOf('--seq') + 1]);

  interface FakeHerdrInput {
    root: string;
    scenarioData: Record<string, unknown>;
  }

  /** Install the executable fake and its scenario under one fixture root. */
  const writeFakeHerdr = (
    input: FakeHerdrInput
  ): { fake: string; scenario: string; log: string } => {
    const fake = join(input.root, 'fake-herdr.js');
    const scenario = join(input.root, 'scenario.json');
    const log = join(input.root, 'calls.jsonl');
    writeFileSync(fake, FAKE_HERDR, { mode: 0o755 });
    writeFileSync(scenario, JSON.stringify(input.scenarioData));
    rmSync(log, { force: true });
    return { fake, scenario, log };
  };

  interface FleetPassInput {
    root: string;
    stateDir: string;
    f: { scenario: Record<string, unknown>; state: Record<string, unknown> };
    now?: number;
    scheduler?: ProjectFleetScheduler;
  }

  /** One full pass over the fake herdr — scenario + plugin ledger in,
   *  result + the recorded call log out. The ledger scope for a
   *  repo-less root is sha1(root) (no common dir resolves). The log is
   *  truncated per pass so multi-pass tests see each tick's calls. */
  const fleetPass = (
    input: FleetPassInput
  ): { r: ReturnType<typeof projectFleet>; calls: string[][] } => {
    const { root, stateDir, f, now = NOW, scheduler = {} } = input;
    const { fake, scenario, log } = writeFakeHerdr({ root, scenarioData: f.scenario });
    const scope = createHash('sha1').update(root).digest('hex').slice(0, 12);
    writeFileSync(join(stateDir, `state-${scope}.json`), JSON.stringify(f.state));
    const r = withEnv(
      {
        HERDR_BIN_PATH: fake,
        HERDR_PLUGIN_STATE_DIR: stateDir,
        FAKE_HERDR_SCENARIO: scenario,
        FAKE_HERDR_LOG: log,
      },
      () => projectFleet(root, now, scheduler)
    );
    // a pass that correctly refuses every write never emits a call —
    // the log then doesn't exist at all (bro-u0yjy)
    return { r, calls: existsSync(log) ? callsOf(log) : [] };
  };

  interface FleetPassDirsInput {
    root: string;
    stateDir: string;
    xdg: string;
    scenarioData: Record<string, unknown>;
  }

  /** The multi-ledger variant — the same fake herdr boundary, with both
   *  the daemon-configured state dir and herdr's XDG plugin-state root. */
  const fleetPassWithDirs = (
    input: FleetPassDirsInput
  ): { r: ReturnType<typeof projectFleet>; calls: string[][] } => {
    const { root, stateDir, xdg, scenarioData } = input;
    const { fake, scenario, log } = writeFakeHerdr({ root, scenarioData });
    const r = withEnv(
      {
        HERDR_BIN_PATH: fake,
        HERDR_PLUGIN_STATE_DIR: stateDir,
        XDG_STATE_HOME: xdg,
        HOME: mkdtempSync(join(tmpdir(), 'proj-home-')),
        FAKE_HERDR_SCENARIO: scenario,
        FAKE_HERDR_LOG: log,
      },
      () => projectFleet(root, NOW)
    );
    return { r, calls: callsOf(log) };
  };

  interface CallQuery {
    calls: string[][];
    verb: string;
  }

  /** One required call by verb — assertions stay outside the test body
   *  so optional chaining doesn't become the test's control flow. */
  const mustCall = (q: CallQuery): string[] => {
    const call = q.calls.find(c => c.slice(0, 2).join(' ') === q.verb);
    if (call === undefined) assert.fail(`missing ${q.verb} call`);
    return call;
  };

  interface FlagQuery {
    call: string[];
    flag: string;
  }

  /** Values immediately after a repeated flag, in argv order. */
  const flagValues = (q: FlagQuery): string[] =>
    q.call.filter((x, i) => x !== q.flag && q.call[i - 1] === q.flag);

  const stateDirOf = (): string => mkdtempSync(join(tmpdir(), 'proj-state-'));
  const plainRoot = (): string => mkdtempSync(join(tmpdir(), 'proj-fleet-'));

  interface PaneSpec {
    id: string;
    ws: string;
    agent?: string;
    label?: string;
  }

  /** A pane row in `pane list` — `agent` only when herdr detected one. */
  const pane = (spec: PaneSpec): Record<string, unknown> => ({
    pane_id: spec.id,
    workspace_id: spec.ws,
    ...(spec.agent !== undefined ? { agent: spec.agent } : {}),
    ...(spec.label !== undefined ? { label: spec.label } : {}),
  });

  const busyPane = {
    shell_pid: 100,
    foreground_processes: [{ pid: 100 }, { pid: 101 }],
  };
  const idlePane = {
    shell_pid: 100,
    foreground_processes: [{ pid: 100 }],
  };

  interface StatusBindingSpec {
    root: string;
    paneId: string;
    ws: string;
  }

  /** The plugin's status-pane record for one tree → pane binding. */
  const statusesOf = (spec: StatusBindingSpec): Record<string, unknown> => ({
    [spec.root]: { pane_id: spec.paneId, workspace: spec.ws, worktree: spec.root },
  });

  /** The one-workspace fixture — scenario + plugin state for a managed
   *  worktree, with pane rows and the status-pane binding overlaid.
   *  Pane rows default to a live non-shell foreground so report-agent
   *  eligibility is explicit in the fixture; pass `processInfo` to
   *  exercise idle/missing-probe cases. */
  interface StatusFixtureInput {
    root: string;
    ws: string;
    panes?: Record<string, unknown>[];
    statuses?: Record<string, unknown>;
    processInfo?: Record<string, unknown>;
  }

  const statusFixture = (
    input: StatusFixtureInput
  ): { scenario: Record<string, unknown>; state: Record<string, unknown> } => {
    const processInfo =
      input.processInfo ??
      Object.fromEntries((input.panes ?? []).map(p => [String(p.pane_id), busyPane]));
    return {
      scenario: {
        worktrees: [{ path: input.root, open_workspace_id: input.ws }],
        workspaces: [{ workspace_id: input.ws, label: 'Old', tokens: {} }],
        ...(input.panes !== undefined ? { panes: input.panes } : {}),
        processInfo,
      },
      state: {
        workspaces: { [input.root]: { ws: input.ws, label: 'Old', managed: true } },
        ...(input.statuses !== undefined ? { statuses: input.statuses } : {}),
      },
    };
  };

  test('a managed workspace gets its rename + metadata writes', () => {
    const root = plainRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: {
        scenario: {
          worktrees: [{ path: root, open_workspace_id: 'w1' }],
          workspaces: [
            {
              workspace_id: 'w1',
              label: '[working·#1] Old Title',
              tokens: { status: 'old', pr: '765', gate: '1t', 'bro.worker': 'stale' },
            },
          ],
        },
        state: {
          workspaces: { [root]: { ws: 'w1', label: '[working·#1] Old Title', managed: true } },
        },
      },
    });
    assert.deepEqual(r, { reachable: true, workspaces: 1, writes: 2, files: 1, leds: 0 });
    const rename = mustCall({ calls, verb: 'workspace rename' });
    // the label is the lane icon + worktree basename — ⚙️ marks the
    // interactive lane (spec bro-l8wqu); the bead title survives on
    // the state file, not the sidebar row
    assert.deepEqual(rename.slice(0, 4), ['workspace', 'rename', 'w1', `⚙️ ${basename(root)}`]);
    const meta = mustCall({ calls, verb: 'workspace report-metadata' });
    assert.deepEqual(flagValues({ call: meta, flag: '--token' }), ['status=idle']);
    assert.deepEqual(flagValues({ call: meta, flag: '--clear-token' }), ['pr', 'gate']);
    assert.ok(
      !meta.some(arg => ['bro.worker', 'bro.pr', 'bro.gate'].includes(arg)),
      'dotted legacy keys are invalid under herdr token grammar and must not poison the write'
    );
    // and the state file the status pane renders landed under root
    const st = readFleetState(fleetStatusPath(root, root));
    assert.equal(st?.workspace, 'w1');
    assert.equal(st?.title, 'Old Title');
  });

  test('workspace metadata carries semantic status plus orthogonal pr/gate tokens', () => {
    const root = mkdtempSync(join(tmpdir(), 'proj-meta-tokens-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const actDir = join(root, '.git', 'bro', 'act-state');
    mkdirSync(actDir, { recursive: true });
    writeFileSync(
      join(actDir, 'pr765.json'),
      JSON.stringify({
        fetchedAt: NOW,
        state: { pr: 765, headRef: 'work/b1', state: 'OPEN', openThreads: 2 },
      })
    );
    const stateDir = stateDirOf();
    writeGitLedger({
      root,
      stateDir,
      workspaces: { [root]: { ws: 'w1', label: 'old', managed: true } },
    });
    const { calls } = fleetPass({
      root,
      stateDir,
      f: {
        scenario: {
          worktrees: [{ path: root, branch: 'work/b1', open_workspace_id: 'w1' }],
          workspaces: [{ workspace_id: 'w1', label: 'old', tokens: {} }],
        },
        state: {},
      },
    });
    const meta = calls.find(c => c.slice(0, 2).join(' ') === 'workspace report-metadata');
    assert.ok(meta?.includes('status=idle'));
    assert.ok(meta?.includes('pr=765'));
    assert.ok(meta?.includes('gate=2t'));
  });

  test('a managed workspace with a missing worktree is closed and removed from the ledger', () => {
    const root = plainRoot();
    const missing = join(root, 'gone');
    const stateDir = stateDirOf();
    const { calls } = fleetPass({
      root,
      stateDir,
      f: {
        scenario: {
          worktrees: [{ path: missing, open_workspace_id: 'w-gone' }],
          workspaces: [{ workspace_id: 'w-gone', label: 'Old', tokens: {} }],
        },
        state: {
          workspaces: {
            [missing]: { ws: 'w-gone', label: 'Old', managed: true },
          },
        },
      },
    });
    assert.ok(
      calls.some(c => c.join(' ') === 'workspace close w-gone'),
      'the orphaned workspace is closed'
    );
    const scope = createHash('sha1').update(root).digest('hex').slice(0, 12);
    const state = JSON.parse(readFileSync(join(stateDir, `state-${scope}.json`), 'utf8')) as {
      workspaces: Record<string, unknown>;
    };
    assert.equal(state.workspaces[missing], undefined);
    assert.ok(!calls.some(c => c[0] === 'workspace' && c[1] === 'rename'));
  });

  test('a failed rename vetoes the metadata write (bro-7tdbs)', () => {
    const root = plainRoot();
    process.env.FAKE_HERDR_FAIL_RENAME = '1';
    try {
      const { calls } = fleetPass({
        root,
        stateDir: stateDirOf(),
        f: {
          scenario: {
            worktrees: [{ path: root, open_workspace_id: 'w1' }],
            workspaces: [{ workspace_id: 'w1', label: 'Old', tokens: {} }],
          },
          state: {
            workspaces: { [root]: { ws: 'w1', label: 'Old', managed: true } },
          },
        },
      });
      const rename = calls.find(c => c.slice(0, 2).join(' ') === 'workspace rename');
      assert.ok(rename, 'the pass attempted the needed rename');
      assert.ok(
        !calls.some(c => c.slice(0, 2).join(' ') === 'workspace report-metadata'),
        'a failed rename vetoes the metadata write — no split-brain tokens'
      );
    } finally {
      delete process.env.FAKE_HERDR_FAIL_RENAME;
    }
  });

  test('a stale sibling-state ledger cannot clobber the live ws binding — herdr restart regression', () => {
    const root = plainRoot();
    const fresh = stateDirOf();
    const xdg = mkdtempSync(join(tmpdir(), 'proj-xdg-'));
    const stale = join(xdg, 'herdr', 'plugins', 'bro.fleet');
    mkdirSync(stale, { recursive: true });
    const scope = createHash('sha1').update(root).digest('hex').slice(0, 12);
    const f = statusFixture({ root, ws: 'w1' });
    // the live writer's ledger — current ws binding
    const freshFile = join(fresh, `state-${scope}.json`);
    writeFileSync(freshFile, JSON.stringify(f.state));
    // the herdr-hosted plugin's stale copy — same path pinned to a
    // dead ws id from before the restart, with an older mtime
    const staleFile = join(stale, `state-${scope}.json`);
    writeFileSync(
      staleFile,
      JSON.stringify({
        workspaces: { [root]: { ws: 'w0-dead', label: 'Old', managed: true } },
      })
    );
    const hourAgo = new Date(Date.now() - H);
    utimesSync(staleFile, hourAgo, hourAgo);
    const { r, calls } = fleetPassWithDirs({
      root,
      stateDir: fresh,
      xdg,
      scenarioData: f.scenario,
    });
    assert.equal(r.workspaces, 1);
    const rename = mustCall({ calls, verb: 'workspace rename' });
    assert.deepEqual(rename.slice(0, 3), ['workspace', 'rename', 'w1']);
  });

  test('a NEWER stale ledger still loses — a live ws binding outranks mtime', () => {
    const root = plainRoot();
    const old = stateDirOf();
    const xdg = mkdtempSync(join(tmpdir(), 'proj-xdg-'));
    const newer = join(xdg, 'herdr', 'plugins', 'bro.fleet');
    mkdirSync(newer, { recursive: true });
    const scope = createHash('sha1').update(root).digest('hex').slice(0, 12);
    const f = statusFixture({
      root,
      ws: 'w1',
      statuses: statusesOf({ root, paneId: 'p-status', ws: 'w1' }),
    });
    // the LIVE record sits in the OLDER file — its ws binding and its
    // status-pane binding are both current
    const oldFile = join(old, `state-${scope}.json`);
    writeFileSync(oldFile, JSON.stringify(f.state));
    const hourAgo = new Date(Date.now() - H);
    utimesSync(oldFile, hourAgo, hourAgo);
    // the newer file re-saved a DEAD ws binding for the same path —
    // mtime must not let it clobber the live record. Its status rows
    // carry a dead pane id AND a half-written row without pane_id —
    // neither may hide the older live binding: the push walks the
    // candidate list to the pane that actually answers
    writeFileSync(
      join(newer, `state-${scope}.json`),
      JSON.stringify({
        workspaces: { [root]: { ws: 'w0-dead', label: 'Old', managed: true } },
        statuses: {
          stale: { pane_id: 'p-dead', workspace: 'w1', worktree: root },
          partial: { workspace: 'w1', worktree: root },
        },
      })
    );
    const { r, calls } = fleetPassWithDirs({
      root,
      stateDir: old,
      xdg,
      scenarioData: {
        ...f.scenario,
        // pane list carries the live status pane so the report candidate can be selected
        panes: [{ pane_id: 'p-status', workspace_id: 'w1', label: 'bro: status' }],
        processInfo: { 'p-status': busyPane },
      },
    });
    assert.equal(r.workspaces, 1);
    const rename = mustCall({ calls, verb: 'workspace rename' });
    assert.deepEqual(rename.slice(0, 3), ['workspace', 'rename', 'w1']);
    // the constrained report selects the LIVE pane binding, never the dead one
    const push = calls.find(c => c.slice(0, 2).join(' ') === 'pane report-agent');
    assert.ok(push !== undefined, 'a live status-pane binding gets its constrained report');
    assert.deepEqual(push?.slice(0, 3), ['pane', 'report-agent', 'p-status']);
    assert.ok(!calls.some(c => c.includes('p-dead')));
  });

  test(
    'an acp session owner lands lane + events + the 🤖 label (spec bro-l8wqu)',
    macosParity,
    () => {
      const { root, stateDir } = acpProjectorFixture({
        prefix: 'proj-acp-',
        agentId: 'a1',
        provider: 'oc',
        log: true,
        providerConfig: true,
      });
      const { calls } = fleetPass({
        root,
        stateDir,
        f: gitWorkspacePass({ root }),
      });
      // the doc the session pane + the plugin's lane read consume
      const st = readFleetState(fleetStatusPath(join(root, '.git'), root));
      assert.equal(st?.lane, 'acp');
      assert.equal(st?.events, join(root, '.git', 'bro', 'agents', 'a1.events.jsonl'));
      assert.equal(st?.acpSessionId, 'ses_1');
      // and the workspace label keeps the robot marker on the acp lane
      const rename = calls.find(c => c.slice(0, 2).join(' ') === 'workspace rename');
      assert.deepEqual(rename?.slice(0, 4), ['workspace', 'rename', 'w1', `🤖 ${basename(root)}`]);
    }
  );

  test('a CLI-provider bro agent wears the robot too (bro-2dc)', macosParity, () => {
    const { root, stateDir } = projectorFixture({
      prefix: 'proj-robot-',
      build: root => ({
        entries: {
          'mol-1': {
            agentId: 'a1',
            backend: 'herdr',
            worktree: root,
            provider: 'cursor',
            spawnedAt: new Date(NOW).toISOString(),
          },
        },
        workspaces: { [root]: { ws: 'w1', label: 'old', managed: true } },
      }),
    });
    const { calls } = fleetPass({
      root,
      stateDir,
      f: gitWorkspacePass({ root }),
    });
    const st = readFleetState(fleetStatusPath(join(root, '.git'), root));
    // the doc carries the ownership fact — the plugin's robotsRead reads it
    assert.equal(st?.agentOwned, true);
    // the lane stays untouched — a CLI provider is not the acp lane
    assert.equal(st?.lane, undefined);
    const rename = calls.find(c => c.slice(0, 2).join(' ') === 'workspace rename');
    assert.deepEqual(rename?.slice(0, 4), ['workspace', 'rename', 'w1', `🤖 ${basename(root)}`]);
  });

  test('an acp agentId with path traversal cannot escape the events directory', () => {
    const { root, stateDir } = acpProjectorFixture({
      prefix: 'proj-acp-traversal-',
      agentId: '../outside',
      provider: 'oc',
      providerConfig: true,
    });
    fleetPass({
      root,
      stateDir,
      f: gitWorkspacePass({ root }),
    });
    const st = readFleetState(fleetStatusPath(join(root, '.git'), root));
    assert.equal(st?.events, undefined);
    assert.equal(existsSync(join(root, '.git', 'bro', 'outside.events.jsonl')), false);
  });

  test('a corrupt registry skips every write of the pass (bro-u0yjy)', () => {
    const root = mkdtempSync(join(tmpdir(), 'proj-corrupt-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.git', 'bro', 'agents'), { recursive: true });
    // torn write — valid ENOENT-empty is fine, corrupt JSON is degradation
    writeFileSync(join(root, '.git', 'bro', 'agents.json'), '{ "mol-1": {');
    const stateDir = stateDirOf();
    writeGitLedger({
      root,
      stateDir,
      workspaces: { [root]: { ws: 'w1', label: 'old', managed: true } },
    });
    const { r, calls } = fleetPass({
      root,
      stateDir,
      f: gitWorkspacePass({ root }),
    });
    assert.equal(r.degraded, 'registry read');
    assert.equal(r.writes, 0);
    // no rename/meta write can land while worker evidence is unreadable
    assert.ok(!calls.some(c => c[0] === 'workspace'));
  });

  /** The filesystem fixture every projector-pass test needs: a repo
   *  root, an agents registry, and the herdr state file. Entries and
   *  workspaces are built lazily with the root in hand — the registry
   *  row's worktree is the root itself. */
  interface ProjectorFixtureInput {
    prefix: string;
    build: (root: string) => {
      entries: Record<string, unknown>;
      workspaces: Record<string, unknown>;
      config?: Record<string, unknown>;
    };
  }

  interface GitLedgerInput {
    root: string;
    stateDir: string;
    workspaces: Record<string, unknown>;
  }

  /** Write the plugin ledger under the git-common-dir scope the daemon
   *  resolves for a real repository root. */
  const writeGitLedger = (input: GitLedgerInput): void => {
    const scope = createHash('sha1').update(join(input.root, '.git')).digest('hex').slice(0, 12);
    writeFileSync(
      join(input.stateDir, `state-${scope}.json`),
      JSON.stringify({ workspaces: input.workspaces })
    );
  };

  const gitWorkspacePass = (input: { root: string }): FleetPassInput['f'] => ({
    scenario: {
      worktrees: [{ path: input.root, open_workspace_id: 'w1' }],
      workspaces: [{ workspace_id: 'w1', label: 'old' }],
    },
    state: {},
  });

  const projectorFixture = (input: ProjectorFixtureInput): { root: string; stateDir: string } => {
    const root = mkdtempSync(join(tmpdir(), input.prefix));
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.git', 'bro', 'agents'), { recursive: true });
    const { entries, workspaces, config = {} } = input.build(root);
    writeFileSync(join(root, 'bro.config.json'), JSON.stringify(config));
    writeFileSync(join(root, '.git', 'bro', 'agents.json'), JSON.stringify(entries));
    const stateDir = stateDirOf();
    writeGitLedger({ root, stateDir, workspaces });
    return { root, stateDir };
  };

  interface AcpFixtureInput {
    prefix: string;
    agentId: string;
    provider: string;
    log?: boolean;
    providerConfig?: boolean;
  }

  /** The shared acp registry fixture — the tests vary identity, log
   *  presence, and whether the provider still exists in the config. */
  const acpProjectorFixture = (input: AcpFixtureInput): { root: string; stateDir: string } =>
    projectorFixture({
      prefix: input.prefix,
      build: root => ({
        entries: {
          'mol-1': {
            agentId: input.agentId,
            backend: 'acp',
            worktree: root,
            provider: input.provider,
            acpSessionId: 'ses_1',
            ...(input.log === true ? { log: '/a1.log' } : {}),
            spawnedAt: new Date(NOW).toISOString(),
          },
        },
        workspaces: { [root]: { ws: 'w1', label: 'old', managed: true } },
        ...(input.providerConfig === true
          ? { config: { providers: { oc: { type: 'acp', command: 'opencode acp' } } } }
          : {}),
      }),
    });

  test(
    'an acp worker whose provider left the config keeps its lane (bro-iik6m)',
    macosParity,
    () => {
      // no providers section in the config — the entry's acpSessionId is
      // the only evidence the worker is an acp lane
      const { root, stateDir } = acpProjectorFixture({
        prefix: 'proj-acp-gone-',
        agentId: 'a1',
        provider: 'oc-removed',
        log: true,
      });
      fleetPass({
        root,
        stateDir,
        f: gitWorkspacePass({ root }),
      });
      const st = readFleetState(fleetStatusPath(join(root, '.git'), root));
      assert.equal(st?.lane, 'acp');
    }
  );

  test('a user-owned workspace is never touched', () => {
    const root = plainRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: {
        scenario: {
          worktrees: [{ path: root, open_workspace_id: 'wUser' }],
          workspaces: [{ workspace_id: 'wUser', label: 'mine' }],
        },
        // recorded but NOT managed — a workspace the user opened themselves
        state: { workspaces: { [root]: { ws: 'wUser', managed: false } } },
      },
    });
    assert.deepEqual(r, { reachable: true, workspaces: 0, writes: 0, files: 0, leds: 0 });
    const flat = calls.flat().join(' ');
    assert.ok(!flat.includes('rename'));
    assert.ok(!flat.includes('report-metadata'));
    assert.ok(!flat.includes('report-agent'));
    assert.equal(readFleetState(fleetStatusPath(root, root)), undefined);
  });

  test('the state file carries the same verdict the label shows', () => {
    const root = armedRoot();
    const { r } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({ root, ws: 'wF' }),
    });
    assert.equal(r.files, 1);
    const st = readFleetState(fleetStatusPath(root, root));
    assert.equal(st?.v, 1);
    assert.equal(st?.worktree, root);
    assert.equal(st?.workspace, 'wF');
    assert.equal(st?.status, 'no PR');
    assert.deepEqual(st?.led, { state: 'unknown' });
  });

  test('the projector reports through the recorded live status pane — and only it', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wB',
        panes: [pane({ id: 'wB:p1', ws: 'wB' }), pane({ id: 'wB:p2', ws: 'wB' })],
        statuses: statusesOf({ root, paneId: 'wB:p1', ws: 'wB' }),
      }),
    });
    assert.equal(r.leds, 1);
    const report = mustCall({ calls, verb: 'pane report-agent' });
    assert.deepEqual(report.slice(0, 7), [
      'pane',
      'report-agent',
      'wB:p1',
      '--source',
      'bro:fleet',
      '--agent',
      'fleet',
    ]);
    assert.ok(report[7] === '--seq' && seqOf(report) >= NOW * 1e3);
    assert.deepEqual(report.slice(9), ['--state', 'unknown']);
    const paneMeta = mustCall({ calls, verb: 'pane report-metadata' });
    assert.equal(paneMeta[2], 'wB:p1');
    assert.deepEqual(flagValues({ call: paneMeta, flag: '--state-label' }), ['unknown=no PR']);
    // never a release, never a report on the unrecorded pane
    assert.ok(!calls.some(c => c[1] === 'release-agent'));
    assert.ok(!calls.some(c => c.includes('wB:p2') && c[0] === 'pane' && c[1] !== 'list'));
  });

  test('a status pane bound to a foreign agent gets no push', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wX',
        panes: [pane({ id: 'wX:p1', ws: 'wX', agent: 'devin' })],
        statuses: statusesOf({ root, paneId: 'wX:p1', ws: 'wX' }),
      }),
    });
    assert.equal(r.leds, 0);
    assert.equal(r.files, 1);
    assert.ok(calls.some(c => c.slice(0, 2).join(' ') === 'pane list'));
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
    assert.ok(
      calls.some(c => c.slice(0, 2).join(' ') === 'pane report-metadata'),
      'metadata stays safe on a foreign-agent pane — it never seizes HookAuthority'
    );
  });

  test('a pane bound to its own status/session view identity is not overwritten', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wO',
        panes: [pane({ id: 'wO:p1', ws: 'wO', agent: 'bro-status', label: 'bro: status' })],
      }),
    });
    assert.equal(r.leds, 0);
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
    assert.ok(
      calls.some(c => c.slice(0, 2).join(' ') === 'pane report-metadata'),
      'the self-reporting pane still receives presentation metadata'
    );
  });

  test('a pane already carrying the fleet report identity is refreshed', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wF',
        panes: [pane({ id: 'wF:p1', ws: 'wF', agent: 'fleet', label: 'bro: native-1' })],
      }),
    });
    assert.equal(r.leds, 1);
    const report = calls.find(c => c[1] === 'report-agent');
    assert.deepEqual(report?.slice(0, 3), ['pane', 'report-agent', 'wF:p1']);
  });

  test('a status pane missing from pane list gets no push', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wM',
        panes: [pane({ id: 'wM:p2', ws: 'wM' })],
        statuses: statusesOf({ root, paneId: 'wM:p1', ws: 'wM' }),
      }),
    });
    assert.equal(r.leds, 0);
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
  });

  test('managed pane labels get state-label metadata; report-agent picks the live unbound mirror', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wL',
        panes: [
          pane({ id: 'p-mirror', ws: 'wL', label: 'bro: native-1' }),
          pane({ id: 'p-devin', ws: 'wL', agent: 'devin', label: 'bro: session' }),
          pane({ id: 'p-user', ws: 'wL', label: 'scratch' }),
        ],
      }),
    });
    assert.equal(r.leds, 1);
    const metas = calls.filter(c => c.slice(0, 2).join(' ') === 'pane report-metadata');
    assert.deepEqual(
      new Set(metas.map(c => c[2])),
      new Set(['p-mirror', 'p-devin']),
      'metadata lands on every bro-managed pane, including a devin-owned one'
    );
    assert.ok(metas.every(c => c.includes('--state-label') && c.includes('unknown=no PR')));
    assert.ok(
      metas.every(c => !c.includes('--agent')),
      'projector metadata stays unguarded — an agent guard would hide it on foreign-owned panes'
    );
    assert.ok(
      metas.every(c => c[c.indexOf('--source') + 1] === 'bro:fleet-projector'),
      'the projector source is distinct from the report authority and view reporters'
    );
    const report = calls.find(c => c.slice(0, 2).join(' ') === 'pane report-agent');
    assert.deepEqual(report?.slice(0, 3), ['pane', 'report-agent', 'p-mirror']);
    assert.ok(!calls.some(c => c.slice(0, 3).join(' ') === 'pane report-agent p-devin'));
    assert.ok(!metas.some(c => c[2] === 'p-user'), 'user-owned panes are never metadata targets');
  });

  test('the report-agent probe window rotates past the first three eligible panes', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      scheduler: { writeRotation: () => 3 },
      f: statusFixture({
        root,
        ws: 'wR',
        panes: [1, 2, 3, 4].map(n => pane({ id: `p${n}`, ws: 'wR', label: `bro: native-${n}` })),
      }),
    });
    assert.equal(r.leds, 1);
    const report = mustCall({ calls, verb: 'pane report-agent' });
    assert.deepEqual(report.slice(0, 3), ['pane', 'report-agent', 'p4']);
    assert.deepEqual(
      calls
        .filter(c => c.slice(0, 2).join(' ') === 'pane process-info')
        .map(c => c[c.indexOf('--pane') + 1]),
      ['p4'],
      'the rotated probe starts at the fourth pane instead of starving behind the first three'
    );
    const metas = calls.filter(c => c.slice(0, 2).join(' ') === 'pane report-metadata');
    assert.equal(
      metas[0]?.[2],
      'p4',
      'presentation metadata uses the same rotating window, so a wedged prefix cannot starve suffix panes'
    );
  });

  test('the write deadline stops the per-pane fanout after a stalled workspace write', () => {
    const root = armedRoot();
    const f = statusFixture({
      root,
      ws: 'wB',
      panes: [1, 2, 3, 4].map(n => pane({ id: `pb${n}`, ws: 'wB', label: `bro: native-${n}` })),
    });
    f.scenario.delayMs = 25;
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      scheduler: { writeBudgetMs: 30 },
      f,
    });
    assert.match(r.degraded ?? '', /write budget — 1 workspace/);
    assert.ok(calls.some(c => c.slice(0, 2).join(' ') === 'workspace rename'));
    assert.ok(
      !calls.some(c => c.slice(0, 2).join(' ') === 'pane list'),
      'once the budget expires inside the workspace write, pane fanout is deferred to the next pass'
    );
  });

  test('an empty-shell managed pane gets metadata but never report-agent', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wI',
        panes: [pane({ id: 'p-idle', ws: 'wI', label: 'bro: native-1' })],
        processInfo: { 'p-idle': idlePane },
      }),
    });
    assert.equal(r.leds, 0);
    assert.ok(
      calls.some(c => c.slice(0, 2).join(' ') === 'pane report-metadata'),
      'presentation metadata does not depend on report-agent liveness'
    );
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
  });

  test('missing process-info is not proof of life — no report-agent', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wU',
        panes: [pane({ id: 'p-unknown', ws: 'wU', label: 'bro: native-1' })],
        processInfo: {},
      }),
    });
    assert.equal(r.leds, 0);
    assert.ok(calls.some(c => c.slice(0, 2).join(' ') === 'pane process-info'));
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
  });

  test('an unmanaged live pane in a managed workspace is left alone', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({
        root,
        ws: 'wS',
        panes: [pane({ id: 'p-user', ws: 'wS', label: 'scratch' })],
      }),
    });
    assert.equal(r.leds, 0);
    assert.ok(!calls.some(c => c[1] === 'report-agent'));
    assert.ok(!calls.some(c => c.slice(0, 2).join(' ') === 'pane report-metadata'));
  });

  test('no status-pane record → the file still lands, and no pane write is emitted', () => {
    const root = armedRoot();
    const { r, calls } = fleetPass({
      root,
      stateDir: stateDirOf(),
      f: statusFixture({ root, ws: 'wN' }),
    });
    assert.equal(r.files, 1);
    assert.equal(r.leds, 0);
    assert.ok(calls.some(c => c.slice(0, 2).join(' ') === 'pane list'));
    assert.ok(
      !calls.some(c => c[0] === 'pane' && (c[1] === 'report-agent' || c[1] === 'report-metadata'))
    );
  });

  test('an identical projection is a no-op write — the watch only fires on moves', () => {
    const root = armedRoot();
    const dir = stateDirOf();
    const f = statusFixture({ root, ws: 'wD' });
    assert.equal(fleetPass({ root, stateDir: dir, f: f }).r.files, 1);
    assert.equal(fleetPass({ root, stateDir: dir, f: f }).r.files, 0);
  });

  test('a state file survives a blind ledger and is pruned once the tree is gone', () => {
    const root = armedRoot();
    const dir = stateDirOf();
    const path = fleetStatusPath(root, root);
    // seed as if a previous managed pass wrote it
    const first = fleetPass({
      root,
      stateDir: dir,
      f: statusFixture({ root, ws: 'wP' }),
    });
    assert.equal(first.r.files, 1);
    assert.ok(readFleetState(path) !== undefined);
    // the ledger record vanishes but the workspace is still open —
    // the file stays: a blind read must not blank the pane
    const blind = fleetPass({
      root,
      stateDir: dir,
      f: {
        scenario: {
          worktrees: [{ path: root, open_workspace_id: 'wP' }],
          workspaces: [{ workspace_id: 'wP', label: 'x' }],
        },
        state: { workspaces: { [root]: { ws: 'wP', managed: false } } },
      },
    });
    assert.equal(blind.r.workspaces, 0);
    assert.ok(readFleetState(path) !== undefined);
    // the tree leaves herdr's list entirely → residue is swept
    const gone = fleetPass({
      root,
      stateDir: dir,
      f: {
        scenario: { worktrees: [], workspaces: [] },
        state: { workspaces: {} },
      },
    });
    assert.equal(gone.r.workspaces, 0);
    assert.equal(readFleetState(path), undefined);
  });

  test(
    'pruning one session keeps another session armed worktree and drops an orphan',
    macosParity,
    () => {
      const root = mkdtempSync(join(tmpdir(), 'proj-fleet-shared-'));
      execFileSync('git', ['init', '-q', root]);
      const foreign = join(root, 'preview-tree');
      const orphan = join(root, 'orphan-tree');
      mkdirSync(foreign);
      mkdirSync(orphan);
      const hooks = join(root, '.git', 'bro', 'hooks');
      mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, 'preview.work'), `session preview\ncheckout:${foreign}\n`);
      const dir = stateDirOf();
      const statusBase = join(root, '.git');
      const f = statusFixture({ root, ws: 'w-prod' });
      const scope = createHash('sha1').update(statusBase).digest('hex').slice(0, 12);
      writeFileSync(join(dir, `state-${scope}.json`), JSON.stringify(f.state));
      assert.equal(fleetPass({ root, stateDir: dir, f: f }).r.files, 1);
      const current = readFileSync(fleetStatusPath(statusBase, root), 'utf8');
      writeFileSync(fleetStatusPath(statusBase, foreign), current);
      writeFileSync(fleetStatusPath(statusBase, orphan), current);

      fleetPass({ root, stateDir: dir, f: f });

      assert.ok(readFleetState(fleetStatusPath(statusBase, foreign)) !== undefined);
      assert.equal(readFleetState(fleetStatusPath(statusBase, orphan)), undefined);
    }
  );

  test('the seq is monotonic per source — a clock regress cannot emit a stale one', () => {
    const root = armedRoot();
    const dir = stateDirOf();
    const f = statusFixture({
      root,
      ws: 'wQ',
      panes: [pane({ id: 'wQ:p1', ws: 'wQ' })],
      statuses: statusesOf({ root, paneId: 'wQ:p1', ws: 'wQ' }),
    });
    const seqOfReport = (calls: string[][]): number => {
      const c = calls.find(x => x[1] === 'report-agent');
      assert.ok(c !== undefined);
      return seqOf(c);
    };
    const a = seqOfReport(fleetPass({ root, stateDir: dir, f: f }).calls);
    // wall clock jumps backward — the second seq must still outrank the first
    const b = seqOfReport(fleetPass({ root, stateDir: dir, f: f, now: NOW - 60_000 }).calls);
    assert.ok(b > a, `${b} should exceed ${a} after a clock regress`);
  });
});
