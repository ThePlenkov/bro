import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type BroLock,
  createEmptyLock,
  hashPluginTree,
  hashSetupConfigLayers,
  type LockedSkillProjection,
  runBroLockSetup,
  SKILL_CATALOG_SCHEMA,
  type SkillIndexProjection,
} from '@broject/core';
import { runSkillsCommand } from './skills-entry.ts';
import {
  dormantLine,
  loadSkillLifecycleLock,
  readLockedSkillInstructions,
} from './skills-lifecycle.ts';
import { capture, initRepo, tmpDir } from './testrepo.ts';

function artifact(name: string): {
  root: string;
  treeHash: string;
  manifest: ReturnType<typeof hashPluginTree>['entries'];
} {
  const root = tmpDir(`bro69-cli-${name}-`);
  mkdirSync(join(root, 'instructions'), { recursive: true });
  writeFileSync(join(root, 'instructions', 'act.md'), '# exact body\nsecond line\n');
  writeFileSync(
    join(root, 'skills.catalog.json'),
    `${JSON.stringify({
      schema: SKILL_CATALOG_SCHEMA,
      skills: [
        {
          id: '@broject/review-act',
          version: '1.0.0',
          summary: 'Act on reviews',
          instructions: 'instructions/act.md',
          requires: [],
          lifecycle: { status: 'curated', evidenceRefs: ['evidence'] },
        },
      ],
    })}\n`
  );
  const tree = hashPluginTree(root);
  return { root, treeHash: tree.treeHash, manifest: tree.entries };
}

function fixture(state: 'active' | 'dormant' = 'active'): {
  lock: BroLock;
  projection: SkillIndexProjection;
  root: string;
} {
  const tree = artifact(state);
  const lock = createEmptyLock('test');
  lock.plugins['@broject/skills'] = {
    version: '1.0.0',
    origin: tree.root,
    trustTier: 'local',
    treeHash: tree.treeHash,
    manifest: tree.manifest,
  };
  const dormantReasons: LockedSkillProjection['dormantReasons'] =
    state === 'dormant' ? [{ code: 'slot_unfilled', slot: '@broject/search.provider' }] : [];
  const skill: LockedSkillProjection = {
    id: '@broject/review-act',
    version: '1.0.0',
    summary: 'Act on reviews',
    instructions: 'instructions/act.md',
    state,
    requires: [],
    dormantReasons,
    plugin: { ref: '@broject/skills', version: '1.0.0' },
    artifactLocator: tree.root,
    artifactTreeHash: tree.treeHash,
    lifecycle: { status: 'curated', evidenceRefs: ['evidence'] },
  };
  return {
    lock,
    root: tree.root,
    projection: {
      schema: 'bro.skill-index.v1',
      index: state === 'active' ? ['@broject/review-act@1.0.0 — Act on reviews'] : [],
      skills: [skill],
    },
  };
}

test('show reads exact instruction bytes only after whole-tree verification', () => {
  const { lock, projection } = fixture();
  const read = readLockedSkillInstructions({ lock, projection, id: '@broject/review-act' });
  assert.equal(read.ok, true);
  if (read.ok) assert.equal(read.contents.toString('utf8'), '# exact body\nsecond line\n');
});

test('show refuses a tampered artifact tree with lockfile.integrity_mismatch', () => {
  const { lock, projection, root } = fixture();
  writeFileSync(join(root, 'instructions', 'act.md'), '# tampered\n');
  const read = readLockedSkillInstructions({ lock, projection, id: '@broject/review-act' });
  assert.equal(read.ok, false);
  if (!read.ok) assert.equal(read.code, 'lockfile.integrity_mismatch');
});

test('dormant and unknown invocation refuse before artifact access', () => {
  const { lock, projection } = fixture('dormant');
  const dormantSkill = projection.skills[0];
  assert.ok(dormantSkill !== undefined);
  dormantSkill.artifactLocator = join(tmpDir('bro69-cli-missing-'), 'absent');
  const dormant = readLockedSkillInstructions({ lock, projection, id: '@broject/review-act' });
  assert.equal(dormant.ok, false);
  if (!dormant.ok) {
    assert.equal(dormant.code, 'skills.dormant');
    assert.match(dormant.message, /slot_unfilled/);
  }
  const unknown = readLockedSkillInstructions({ lock, projection, id: '@broject/unknown' });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, 'skills.unknown');
});

function lockedRepo(name: string): { main: string; artifactRoot: string; treeHash: string } {
  const { main } = initRepo(`bro69-lock-${name}-`);
  const tree = artifact(`locked-${name}`);
  runBroLockSetup(
    {
      coreVersion: 'test',
      plugins: [
        {
          ref: '@broject/skills',
          version: '1.0.0',
          origin: { type: 'file', path: tree.root, treeHash: tree.treeHash },
          implements: [{ slot: 'skills.catalog', semver: '^1' }],
        },
      ],
      configHashes: hashSetupConfigLayers({ cwd: main }),
    },
    { lockPath: join(main, '.bro', 'bro.lock') }
  );
  return { main, artifactRoot: tree.root, treeHash: tree.treeHash };
}

test('lifecycle lock loading accepts a current valid lockfile', () => {
  const repo = lockedRepo('valid');
  const loaded = loadSkillLifecycleLock(repo.main);
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.value.projection.skills.length, 1);
    assert.equal(loaded.value.projection.index.length, 1);
  }
});

test('lifecycle lock loading fails missing and malformed lockfiles nonzero', () => {
  const missing = loadSkillLifecycleLock(initRepo('bro69-lock-missing-').main);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.diagnostics[0]?.code, 'lockfile.missing');

  const malformed = lockedRepo('malformed');
  writeFileSync(join(malformed.main, '.bro', 'bro.lock'), '{not json');
  const invalid = loadSkillLifecycleLock(malformed.main);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.diagnostics[0]?.code, 'lockfile.invalid');
});

test('lifecycle lock loading treats config drift as a stale lockfile failure', () => {
  const repo = lockedRepo('stale');
  writeFileSync(join(repo.main, 'bro.config.ts'), 'export default {}\n');
  const stale = loadSkillLifecycleLock(repo.main);
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.diagnostics[0]?.code, 'config.drift');
    assert.match(stale.diagnostics[0]?.message ?? '', /stale/);
  }
});

async function invokeSkills(
  args: string[]
): Promise<{ code: number; out: string[]; err: string[] }> {
  const prior = process.exitCode;
  const priorState = process.env.XDG_STATE_HOME;
  process.exitCode = undefined;
  process.env.XDG_STATE_HOME = tmpDir('bro69-cli-state-');
  try {
    const captured = await capture(async () => {
      await runSkillsCommand(args);
    });
    return { ...captured, code: process.exitCode ?? captured.code };
  } finally {
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    process.exitCode = prior;
  }
}

test('bro skills prints the lazy active index and filtered JSON projection', async () => {
  const repo = lockedRepo('command');
  const text = await invokeSkills(['--root', repo.main]);
  assert.equal(text.code, 0);
  assert.deepEqual(text.out, ['@broject/review-act@1.0.0 — Act on reviews']);

  const json = await invokeSkills(['--root', repo.main, '--json']);
  assert.equal(json.code, 0);
  const doc = JSON.parse(json.out[0] ?? '') as {
    schema?: string;
    skills?: { id?: string; state?: string }[];
  };
  assert.equal(doc.schema, 'bro.skills.v1');
  assert.deepEqual(
    doc.skills?.map(skill => [skill.id, skill.state]),
    [['@broject/review-act', 'active']]
  );

  const dormant = await invokeSkills(['--root', repo.main, '--dormant']);
  assert.equal(dormant.code, 0);
  assert.deepEqual(dormant.out, []);
});

function invokeShowBytes(args: string[]): { code: number; stdout: Buffer } {
  const priorExitCode = process.exitCode;
  const priorState = process.env.XDG_STATE_HOME;
  const priorWrite = process.stdout.write;
  const chunks: Buffer[] = [];
  process.exitCode = undefined;
  process.env.XDG_STATE_HOME = tmpDir('bro69-cli-state-');
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(Buffer.from(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    void runSkillsCommand(args);
    return { code: process.exitCode ?? 0, stdout: Buffer.concat(chunks) };
  } finally {
    process.stdout.write = priorWrite;
    if (priorState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = priorState;
    process.exitCode = priorExitCode;
  }
}

test('bro skills show writes exact verified instruction bytes without added framing', () => {
  const repo = lockedRepo('show-command');
  const shown = invokeShowBytes(['show', '--root', repo.main, '@broject/review-act']);
  assert.equal(shown.code, 0);
  assert.equal(shown.stdout.toString('utf8'), '# exact body\nsecond line\n');
});

test('dormant text carries every machine-readable reason code and actionable detail', () => {
  const { projection } = fixture('dormant');
  const skill = projection.skills[0];
  assert.ok(skill !== undefined);
  assert.equal(
    dormantLine(skill),
    '@broject/review-act@1.0.0 — slot_unfilled(@broject/search.provider)'
  );
});
