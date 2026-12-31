import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import type { BroLock } from './bro-lock.ts';
import {
  type ResolutionPlugin,
  resolveBroLock,
  SetupResolutionError,
  type SetupResolutionInput,
} from './resolution.ts';
import {
  buildSkillIndexProjection,
  type CatalogedSkill,
  classifySkill,
  parseSkillCatalogBytes,
  SKILL_CATALOG_SCHEMA,
  SKILL_INDEX_PROJECTION_KEY,
  type SkillDescriptor,
  type SkillIndexProjection,
  skillIndexProjectionFromLock,
  validateSkillDescriptor,
} from './skills-lifecycle.ts';
import type { QuerySlotContract } from './slot-contract.ts';
import { tmpDir } from './testtmp.ts';
import { hashPluginTree } from './tree-manifest.ts';

const QUERY: QuerySlotContract = {
  shape: 'query',
  id: '@broject/search.provider',
  semver: '2.1.0',
  supportedModes: ['single', 'multi'],
  merge: 'tagged-union',
  timeoutMs: 1000,
  onError: 'fail-open-with-provenance',
};

function descriptor(overrides: Record<string, unknown> = {}): SkillDescriptor {
  return {
    id: '@broject/review-act',
    version: '1.2.3',
    summary: 'Act on review findings with evidence',
    instructions: 'instructions/review-act.md',
    requires: [{ slot: QUERY.id, range: '^2.0.0' }],
    lifecycle: { status: 'curated', evidenceRefs: ['evidence/review-act.jsonl'] },
    ...overrides,
  } as SkillDescriptor;
}

function catalogBytes(skills: unknown[]): Buffer {
  return Buffer.from(JSON.stringify({ schema: SKILL_CATALOG_SCHEMA, skills }), 'utf8');
}

function duplicateSummaryRow(id: string): string {
  return JSON.stringify({ ...descriptor(), id }).replace(
    '"summary":"Act on review findings with evidence"',
    '"summary":"first","summary":"second"'
  );
}

function source(
  artifactTreeHash = 'a'.repeat(64)
): Omit<CatalogedSkill, 'descriptor' | 'contribution'> {
  return {
    plugin: { ref: '@broject/skills', version: '1.0.0' },
    artifactLocator: '/artifact',
    artifactTreeHash,
  };
}

function cataloged(skill: SkillDescriptor, artifactTreeHash = 'a'.repeat(64)): CatalogedSkill {
  return { ...source(artifactTreeHash), descriptor: skill, contribution: JSON.stringify(skill) };
}

test('descriptor registration validation accepts the complete static contract', () => {
  const valid = validateSkillDescriptor(descriptor());
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.descriptor.instructions, 'instructions/review-act.md');
});

test('descriptor registration rejects multiline and overlong summaries without truncating', () => {
  for (const summary of ['one\ntwo', 'x'.repeat(121)]) {
    const invalid = validateSkillDescriptor(descriptor({ summary }));
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.failure.field, 'summary');
  }
});

test('descriptor registration rejects hook-like or speculative metadata as unknown fields', () => {
  const hooked = validateSkillDescriptor(descriptor({ hooks: ['pre-tool-use'] }));
  assert.equal(hooked.ok, false);
  if (!hooked.ok) assert.equal(hooked.failure.field, 'hooks');
  const speculative = validateSkillDescriptor(descriptor({ lifecycle: { status: 'curated' } }));
  assert.equal(speculative.ok, false);
  if (!speculative.ok) assert.equal(speculative.failure.field, 'lifecycle.evidenceRefs');
});

test('descriptor registration rejects malformed Unicode ids and invalid optional decision refs', () => {
  const loneSurrogate = validateSkillDescriptor(
    descriptor({ id: `@example/${String.fromCharCode(0xd800)}` })
  );
  assert.equal(loneSurrogate.ok, false);
  if (!loneSurrogate.ok) assert.equal(loneSurrogate.failure.field, 'id');

  for (const decisionRef of ['', null, 42]) {
    const lifecycle = { status: 'curated', evidenceRefs: ['evidence.jsonl'], decisionRef };
    const invalid = validateSkillDescriptor(descriptor({ lifecycle }));
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.failure.field, 'lifecycle.decisionRef');
  }
});

test('catalog parsing rejects duplicate keys and undeclared catalog metadata', () => {
  for (const text of [
    `{"schema":"${SKILL_CATALOG_SCHEMA}","skills":[],"skills":[]}`,
    `{"schema":"${SKILL_CATALOG_SCHEMA}","skills":[],"hooks":[]}`,
  ]) {
    const parsed = parseSkillCatalogBytes(Buffer.from(text, 'utf8'), source());
    assert.equal(parsed.skills.length, 0);
    assert.equal(parsed.diagnostics[0]?.code, 'skills.invalid_descriptor');
  }
});

test('a duplicate key inside one skill disables that row without hiding valid peers', () => {
  const valid = JSON.stringify(descriptor());
  const invalid = duplicateSummaryRow('@broject/bad');
  const text = `{"schema":"${SKILL_CATALOG_SCHEMA}","skills":[${valid},${invalid}]}`;
  const parsed = parseSkillCatalogBytes(Buffer.from(text, 'utf8'), source());
  assert.equal(parsed.skills.length, 1);
  assert.equal(parsed.skills[0]?.descriptor.id, '@broject/review-act');
  assert.equal(parsed.diagnostics.length, 1);
  assert.equal(parsed.diagnostics[0]?.code, 'skills.invalid_descriptor');
  assert.equal(parsed.diagnostics[0]?.details?.skillId, '@broject/bad');
  assert.equal(parsed.diagnostics[0]?.details?.field, 'summary');
});

test('catalog parsing disables only the invalid descriptor and tags provenance', () => {
  const parsed = parseSkillCatalogBytes(
    catalogBytes([descriptor(), { ...descriptor(), id: '@broject/bad', summary: 'bad\nbody' }]),
    source()
  );
  assert.equal(parsed.skills.length, 1);
  assert.equal(parsed.diagnostics.length, 1);
  assert.equal(parsed.diagnostics[0]?.code, 'skills.invalid_descriptor');
  assert.equal(parsed.diagnostics[0]?.plugin, '@broject/skills');
  assert.equal(parsed.diagnostics[0]?.details?.artifactSha256, 'a'.repeat(64));
  assert.equal(parsed.diagnostics[0]?.details?.skillId, '@broject/bad');
});

function classifyWith(
  slots: BroLock['slots'],
  requires = descriptor().requires,
  contract: QuerySlotContract = QUERY
) {
  const skill = { ...descriptor(), requires };
  return classifySkill({
    skill: cataloged(skill),
    contracts: new Map([[contract.id, contract]]),
    slots,
    quarantinedPlugins: new Set(),
  });
}

const FILLED_SLOT: BroLock['slots'] = {
  [QUERY.id]: { mode: 'multi', active: ['@broject/search'], disabled: [] },
};

test('dormancy transitions distinguish unknown, incompatible, unfilled, inactive, and filled slots', () => {
  const unknown = classifyWith({}, [{ slot: '@broject/missing.slot', range: '^1' }]);
  assert.deepEqual(unknown.dormantReasons, [
    { code: 'slot_unknown', slot: '@broject/missing.slot' },
  ]);

  const incompatible = classifyWith({}, [{ slot: QUERY.id, range: '^3.0.0' }]);
  assert.deepEqual(incompatible.dormantReasons, [
    {
      code: 'slot_version_incompatible',
      slot: QUERY.id,
      range: '^3.0.0',
      actual: '2.1.0',
    },
  ]);

  const unfilled = classifyWith({});
  assert.deepEqual(unfilled.dormantReasons, [{ code: 'slot_unfilled', slot: QUERY.id }]);

  const inactive = classifyWith({
    [QUERY.id]: {
      mode: 'multi',
      active: [],
      disabled: [{ plugin: '@broject/search', code: 'resolve.semver_disabled', reason: 'major' }],
    },
  });
  assert.equal(inactive.dormantReasons[0]?.code, 'implementation_inactive');

  const active = classifyWith({
    [QUERY.id]: { mode: 'multi', active: ['@broject/search'], disabled: [] },
  });
  assert.equal(active.state, 'active');
  assert.deepEqual(active.dormantReasons, []);
});

test('filled slots with canonical partial contract versions satisfy skill ranges', () => {
  for (const semver of ['2', '2.1']) {
    const active = classifyWith(FILLED_SLOT, descriptor().requires, { ...QUERY, semver });
    assert.equal(active.state, 'active');
    assert.deepEqual(active.dormantReasons, []);
  }
});

test('malformed contract versions cannot satisfy a skill range', () => {
  const dormant = classifyWith(FILLED_SLOT, descriptor().requires, { ...QUERY, semver: '2.x' });
  assert.deepEqual(dormant.dormantReasons, [
    {
      code: 'slot_version_incompatible',
      slot: QUERY.id,
      range: '^2.0.0',
      actual: '2.x',
    },
  ]);
});

test('artifact quarantine is an independent machine-readable dormancy reason', () => {
  const skill = cataloged({ ...descriptor(), requires: [] });
  const classified = classifySkill({
    skill,
    contracts: new Map(),
    slots: {},
    quarantinedPlugins: new Set([skill.plugin.ref]),
  });
  assert.equal(classified.state, 'dormant');
  assert.deepEqual(classified.dormantReasons, [
    { code: 'artifact_quarantined', artifactSha256: skill.artifactTreeHash },
  ]);

  const sameBytesOtherOrigin = classifySkill({
    skill,
    contracts: new Map(),
    slots: {},
    quarantinedPlugins: new Set(['@other/distilled']),
  });
  assert.equal(sameBytesOtherOrigin.state, 'active');
});

test('lazy index contains only active one-line entries in byte-wise id order', () => {
  const base = descriptor();
  const rows = [
    classifySkill({
      skill: cataloged({ ...base, id: '@z/last', requires: [] }),
      contracts: new Map(),
      slots: {},
      quarantinedPlugins: new Set(),
    }),
    classifySkill({
      skill: cataloged({ ...base, id: '@a/first', requires: [] }),
      contracts: new Map(),
      slots: {},
      quarantinedPlugins: new Set(),
    }),
    classifySkill({
      skill: cataloged({ ...base, id: '@m/dormant' }),
      contracts: new Map(),
      slots: {},
      quarantinedPlugins: new Set(),
    }),
  ];
  const projection = buildSkillIndexProjection(rows);
  assert.deepEqual(projection.index, [
    '@a/first@1.2.3 — Act on review findings with evidence',
    '@z/last@1.2.3 — Act on review findings with evidence',
  ]);
  assert.equal(projection.index.join('\n').includes('instruction body'), false);
  assert.deepEqual(
    projection.skills.map(skill => skill.id),
    ['@a/first', '@m/dormant', '@z/last']
  );
});

function makeArtifact(
  name: string,
  files: Record<string, string>
): { path: string; treeHash: string } {
  const path = tmpDir(`bro69-${name}-`);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(path, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return { path, treeHash: hashPluginTree(path).treeHash };
}

function catalogPlugin(
  ref: string,
  artifact: { path: string; treeHash: string }
): ResolutionPlugin {
  return {
    ref,
    version: '1.0.0',
    origin: { type: 'file', path: artifact.path, treeHash: artifact.treeHash },
    implements: [{ slot: 'skills.catalog', semver: '^1' }],
  };
}

function input(overrides: Partial<SetupResolutionInput>): SetupResolutionInput {
  return { coreVersion: 'test', generatedAt: '2026-01-01T00:00:00.000Z', ...overrides };
}

function catalogArtifact(name: string, skill: SkillDescriptor): { path: string; treeHash: string } {
  return makeArtifact(name, {
    'skills.catalog.json': `${JSON.stringify({ schema: SKILL_CATALOG_SCHEMA, skills: [skill] })}\n`,
    'instructions/review-act.md': `# instruction body\n`,
  });
}

test('setup catalogs static artifact descriptors without reading instruction bodies', () => {
  const artifact = catalogArtifact('active', descriptor());
  const catalog = catalogPlugin('@broject/skills', artifact);
  const result = resolveBroLock(input({ plugins: [catalog] }));
  const projection = result.lock.projections[SKILL_INDEX_PROJECTION_KEY];
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok, true);
  assert.equal(typeof projection, 'object');
  if (extracted.ok) {
    assert.equal(extracted.projection.skills.length, 1);
    assert.equal(extracted.projection.skills[0]?.state, 'dormant');
    assert.equal(extracted.projection.skills[0]?.artifactTreeHash, artifact.treeHash);
    assert.equal(extracted.projection.skills[0]?.artifactLocator, artifact.path);
  }
});

test('setup anchors relative artifact paths before projecting their locator', () => {
  const artifact = catalogArtifact('relative', descriptor());
  const relativePath = relative(process.cwd(), artifact.path);
  const catalog = catalogPlugin('@broject/skills', artifact);
  catalog.origin = { type: 'file', path: relativePath, treeHash: artifact.treeHash };
  const result = resolveBroLock(input({ plugins: [catalog] }));
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.equal(extracted.projection.skills[0]?.artifactLocator, artifact.path);
  }
  assert.equal(result.lock.plugins['@broject/skills']?.origin, artifact.path);
});

test('setup keeps a required valid peer when another row has a duplicate key', () => {
  const valid = descriptor({ id: '@broject/valid', requires: [] });
  const rows = `${JSON.stringify(valid)},${duplicateSummaryRow('@broject/bad')}`;
  const artifact = makeArtifact('duplicate-peer', {
    'skills.catalog.json': `{"schema":"${SKILL_CATALOG_SCHEMA}","skills":[${rows}]}\n`,
    'instructions/review-act.md': '# body\n',
  });
  const result = resolveBroLock(
    input({
      plugins: [catalogPlugin('@broject/skills', artifact)],
      skills: { required: [valid.id] },
    })
  );
  assert.equal(result.diagnostics[0]?.code, 'skills.invalid_descriptor');
  assert.equal(result.diagnostics[0]?.details?.skillId, '@broject/bad');
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.deepEqual(
      extracted.projection.skills.map(skill => [skill.id, skill.state]),
      [[valid.id, 'active']]
    );
  }
});

test('distilled catalog artifacts are dormant until their exact tree hash is approved', () => {
  const artifact = catalogArtifact(
    'distilled',
    descriptor({
      requires: [],
      commands: [{ name: 'review', usage: 'review', executable: 'review-bin' }],
    })
  );
  const catalog = catalogPlugin('@broject/skills', artifact);
  const distilled: ResolutionPlugin = {
    ...catalog,
    origin: { type: 'distilled', path: artifact.path, treeHash: artifact.treeHash },
  };
  const result = resolveBroLock(input({ plugins: [distilled] }), {
    approvalStorePath: join(tmpDir('bro69-no-approvals-'), 'approved-distilled.json'),
  });
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(result.diagnostics[0]?.code, 'trust.distilled_quarantined');
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.equal(extracted.projection.skills[0]?.state, 'dormant');
    assert.deepEqual(extracted.projection.skills[0]?.dormantReasons, [
      { code: 'artifact_quarantined', artifactSha256: artifact.treeHash },
    ]);
    assert.equal(extracted.projection.skills[0]?.commands, undefined);
  }
});

test('identical contributions prefer an available origin over a quarantined distilled twin', () => {
  const artifact = catalogArtifact('twin', descriptor({ requires: [] }));
  const local = catalogPlugin('@z/local', artifact);
  const distilled: ResolutionPlugin = {
    ...catalogPlugin('@a/distilled', artifact),
    origin: { type: 'distilled', path: artifact.path, treeHash: artifact.treeHash },
  };
  const result = resolveBroLock(input({ plugins: [distilled, local] }), {
    approvalStorePath: join(tmpDir('bro69-twin-no-approvals-'), 'approved-distilled.json'),
  });
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok, true);
  if (extracted.ok) {
    assert.equal(extracted.projection.skills[0]?.plugin.ref, '@z/local');
    assert.equal(extracted.projection.skills[0]?.state, 'active');
  }
});

test('registration rejects an instruction path that only matches by case folding', () => {
  const artifact = makeArtifact('case-folded-instructions', {
    'skills.catalog.json': `${JSON.stringify({ schema: SKILL_CATALOG_SCHEMA, skills: [descriptor()] })}\n`,
    'instructions/Review-act.md': '# wrong case\n',
  });
  const result = resolveBroLock(input({ plugins: [catalogPlugin('@broject/skills', artifact)] }));
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok && extracted.projection.skills.length, 0);
  assert.equal(result.diagnostics[0]?.code, 'skills.invalid_descriptor');
  assert.equal(result.diagnostics[0]?.details?.field, 'instructions');
});

test('registration disables a descriptor whose instruction path is absent from the artifact', () => {
  const artifact = makeArtifact('missing-instructions', {
    'skills.catalog.json': `${JSON.stringify({ schema: SKILL_CATALOG_SCHEMA, skills: [descriptor()] })}\n`,
  });
  const result = resolveBroLock(input({ plugins: [catalogPlugin('@broject/skills', artifact)] }));
  const extracted = skillIndexProjectionFromLock(result.lock);
  assert.equal(extracted.ok && extracted.projection.skills.length, 0);
  assert.equal(result.diagnostics[0]?.code, 'skills.invalid_descriptor');
  assert.equal(result.diagnostics[0]?.details?.field, 'instructions');
});

function validProjectionFixture(name: string) {
  const artifact = catalogArtifact(name, descriptor({ requires: [] }));
  const result = resolveBroLock(input({ plugins: [catalogPlugin('@broject/skills', artifact)] }));
  const valid = skillIndexProjectionFromLock(result.lock);
  if (!valid.ok) assert.fail('expected a valid projection fixture');
  return { result, projection: valid.projection };
}

function replaceProjection(lock: BroLock, projection: unknown): BroLock {
  const copy = structuredClone(lock);
  copy.projections[SKILL_INDEX_PROJECTION_KEY] = projection;
  return copy;
}

test('lock projection extraction rejects malformed or self-inconsistent rows', () => {
  const { result, projection } = validProjectionFixture('validate');

  const extra = structuredClone(projection) as unknown as {
    skills: Record<string, unknown>[];
  };
  const extraRow = extra.skills[0];
  assert.ok(extraRow !== undefined);
  extraRow.unexpected = true;
  assert.equal(skillIndexProjectionFromLock(replaceProjection(result.lock, extra)).ok, false);

  const inconsistent = structuredClone(projection);
  const inconsistentRow = inconsistent.skills[0];
  assert.ok(inconsistentRow !== undefined);
  inconsistentRow.dormantReasons.push({
    code: 'slot_unfilled',
    slot: '@broject/search.provider',
  });
  assert.equal(
    skillIndexProjectionFromLock(replaceProjection(result.lock, inconsistent)).ok,
    false
  );

  const leaking = structuredClone(projection);
  const leakingRow = leaking.skills[0];
  assert.ok(leakingRow !== undefined);
  leakingRow.state = 'dormant';
  leakingRow.dormantReasons = [
    { code: 'artifact_quarantined', artifactSha256: leakingRow.artifactTreeHash },
  ];
  leakingRow.commands = [{ name: 'review', usage: 'review', executable: 'review-bin' }];
  leaking.index = [];
  assert.equal(skillIndexProjectionFromLock(replaceProjection(result.lock, leaking)).ok, false);
});

test('lock projection extraction rejects unknown top-level keys', () => {
  const { result, projection } = validProjectionFixture('validate-extra-key');
  const projectionWithExtra: Record<string, unknown> = {
    ...projection,
    hooks: [],
  };
  assert.equal(
    skillIndexProjectionFromLock(replaceProjection(result.lock, projectionWithExtra)).ok,
    false
  );
});

function projectionWithActual(projection: SkillIndexProjection, actual: string) {
  const copy = structuredClone(projection);
  const dormantRow = copy.skills[0];
  assert.ok(dormantRow !== undefined);
  dormantRow.state = 'dormant';
  dormantRow.dormantReasons = [
    {
      code: 'slot_version_incompatible',
      slot: '@broject/search.provider',
      range: '^3.0.0',
      actual,
    },
  ];
  copy.index = [];
  return copy;
}

test('lock projection extraction accepts the contract versions setup can record', () => {
  const { result, projection } = validProjectionFixture('validate-partial-version');
  for (const actual of ['2', '2.1', '2.1.0']) {
    const copy = projectionWithActual(projection, actual);
    assert.equal(skillIndexProjectionFromLock(replaceProjection(result.lock, copy)).ok, true);
  }
});

test('byte-identical contributions of the same artifact deduplicate; divergent duplicates fail setup', () => {
  const artifact = catalogArtifact('same', descriptor());
  const deduped = resolveBroLock(
    input({
      plugins: [catalogPlugin('@broject/one', artifact), catalogPlugin('@broject/two', artifact)],
    })
  );
  const projection = skillIndexProjectionFromLock(deduped.lock);
  assert.equal(projection.ok && projection.projection.skills.length, 1);

  const other = catalogArtifact('other', descriptor({ summary: 'A divergent duplicate artifact' }));
  const third = catalogArtifact('third', descriptor({ summary: 'A third divergent artifact' }));
  assert.throws(
    () =>
      resolveBroLock(
        input({
          plugins: [
            catalogPlugin('@broject/one', artifact),
            catalogPlugin('@broject/two', other),
            catalogPlugin('@broject/three', third),
          ],
        })
      ),
    (err: unknown) => {
      if (!(err instanceof SetupResolutionError)) return false;
      if (err.diagnostics[0]?.code !== 'skills.duplicate') return false;
      assert.deepEqual(err.diagnostics[0]?.details?.plugins, [
        '@broject/one',
        '@broject/three',
        '@broject/two',
      ]);
      return true;
    }
  );
});

test('required dormant or absent skills fail resolution before lock emission', () => {
  const artifact = catalogArtifact('required', descriptor());
  const catalog = catalogPlugin('@broject/skills', artifact);
  for (const required of [['@broject/review-act'], ['@broject/absent']]) {
    assert.throws(
      () => resolveBroLock(input({ plugins: [catalog], skills: { required } })),
      (err: unknown) =>
        err instanceof SetupResolutionError &&
        err.diagnostics[0]?.code === 'skills.required_unsatisfied'
    );
  }
});

function invalidRequiredReasons(err: SetupResolutionError): Record<string, unknown>[] {
  const failure = err.diagnostics[0]?.details?.required;
  if (!Array.isArray(failure)) return [];
  const first = failure[0] as { reasons?: unknown } | undefined;
  if (!Array.isArray(first?.reasons)) return [];
  return first.reasons as Record<string, unknown>[];
}

function namesInvalidSummary(err: unknown): boolean {
  if (!(err instanceof SetupResolutionError)) return false;
  if (err.diagnostics[0]?.code !== 'skills.required_unsatisfied') return false;
  const reasons = invalidRequiredReasons(err);
  if (reasons[0]?.code !== 'skills.invalid_descriptor') return false;
  return reasons[0]?.field === 'summary';
}

test('required skills keep catalog-level invalid causes visible when no skill id is parseable', () => {
  const artifact = makeArtifact('missing-catalog', {});
  const catalog = catalogPlugin('@broject/broken-catalog', artifact);
  assert.throws(
    () =>
      resolveBroLock(input({ plugins: [catalog], skills: { required: ['@broject/review-act'] } })),
    (err: unknown) => {
      if (!(err instanceof SetupResolutionError)) return false;
      if (err.diagnostics[0]?.code !== 'skills.required_unsatisfied') return false;
      const reasons = invalidRequiredReasons(err);
      if (reasons[0]?.code !== 'skills.invalid_descriptor') return false;
      return reasons[0]?.field === 'catalog';
    }
  );
});

test('required invalid registration names the descriptor error as the absence reason', () => {
  const invalid = { ...descriptor(), summary: 'bad\nbody' };
  const artifact = catalogArtifact('invalid-required', invalid);
  const catalog = catalogPlugin('@broject/skills', artifact);
  assert.throws(
    () =>
      resolveBroLock(input({ plugins: [catalog], skills: { required: ['@broject/review-act'] } })),
    namesInvalidSummary
  );
});
