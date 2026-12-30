import { Project, Pipeline, ShellStep, Entry, push, changeRequest, manual } from '@sverka/workflow';

const proj = new Project('bro');
const ci = new Pipeline(proj, 'ci', {
  permissions: { contents: 'read' },
});

// Hermetic freshness checks run on the untouched tree — before any
// generator or build can repair drift, matching ci.yml ordering.
const checkPlugins = new ShellStep(ci, 'check-plugins', {
  command: 'npm run check:plugins',
  job: 'verify',
});
const formatCheck = new ShellStep(ci, 'format-check', {
  command: 'npm run format:check',
  job: 'verify',
});

// Generated artifacts must exist before the build and its consumers.
const genPlugins = new ShellStep(ci, 'gen-plugins', {
  command: 'node scripts/gen-plugins.ts',
});
const build = new ShellStep(ci, 'build', {
  command: 'npm run build',
  dependsOn: [genPlugins.node.id],
});

// ci.yml critical path: typecheck + unit tests through the nx-parallel
// runner (nx resolves the dep-tree builds itself).
const typecheckTest = new ShellStep(ci, 'typecheck-test', {
  command:
    'node scripts/nx-parallel.ts run-many -t typecheck test --projects=@broject/core,@broject/bro',
  dependsOn: [genPlugins.node.id],
  job: 'verify',
});

// Pack the cli artifact under test — the tarball ships dist/, so it must
// pack after the build (the "no bin/bro" failure mode otherwise).
const pack = new ShellStep(ci, 'pack', {
  command:
    'npx nx run @broject/bro:build && mkdir -p .bro-pack && (npm pack --pack-destination .bro-pack --workspace @broject/bro 2>/dev/null || (cd packages/cli && npm pack --pack-destination ../../.bro-pack))',
  dependsOn: [genPlugins.node.id],
});

// Capability-pack freshness: verifies @broject/bro-pack metadata and that
// its tarball actually includes pack.json — distinct from the cli tarball.
const checkPack = new ShellStep(ci, 'check-pack', {
  command: 'npm run check:pack',
  dependsOn: [build.node.id],
  job: 'verify',
});

// The e2e tail: same packed artifact, onboarding dispatched on it.
const testE2e = new ShellStep(ci, 'test-e2e', {
  command:
    "node scripts/nx-parallel.ts run-many -t test:e2e --exclude='skills-*,plugins-*-skills-*,.devin-*' --output-style=static",
  dependsOn: [pack.node.id],
  job: 'verify',
});
const checkOnboarding = new ShellStep(ci, 'check-onboarding', {
  command: 'BRO_PUBLISHED_SPEC=$(ls .bro-pack/*.tgz | head -1) npm run check:onboarding',
  dependsOn: [pack.node.id],
  job: 'verify',
});

const lint = new ShellStep(ci, 'lint', {
  command: 'npm run lint',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkEmbedded = new ShellStep(ci, 'check-embedded', {
  command: 'npm run check:embedded',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkCommandDocs = new ShellStep(ci, 'check-command-docs', {
  command: 'npm run check:command-docs',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkContract = new ShellStep(ci, 'check-contract', {
  command: 'npm run check:contract',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkConfigSchema = new ShellStep(ci, 'check-config-schema', {
  command: 'npm run check:config-schema',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkDocs = new ShellStep(ci, 'check-docs', {
  command: 'npm run check:docs',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkCommandBoundaries = new ShellStep(ci, 'check-command-boundaries', {
  command: 'npm run check:command-boundaries',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkProviderNeutral = new ShellStep(ci, 'check-provider-neutral', {
  command: 'npm run check:provider-neutral',
  dependsOn: [build.node.id],
  job: 'verify',
});
const checkPublished = new ShellStep(ci, 'check-published', {
  command: 'npm run check:published',
  dependsOn: [pack.node.id],
  job: 'verify',
});
// Observability only, matching ci.yml — machine-dependent latency never
// gates the verification result, so no --enforce here.
const benchHooks = new ShellStep(ci, 'bench-hooks', {
  command: 'node scripts/bench-hooks.ts --out hooks-latency.json',
  dependsOn: [build.node.id],
  job: 'verify',
});

const roots = [
  typecheckTest.node.id,
  checkPack.node.id,
  testE2e.node.id,
  lint.node.id,
  formatCheck.node.id,
  checkEmbedded.node.id,
  checkCommandDocs.node.id,
  checkContract.node.id,
  checkConfigSchema.node.id,
  checkPlugins.node.id,
  checkDocs.node.id,
  checkCommandBoundaries.node.id,
  checkProviderNeutral.node.id,
  checkOnboarding.node.id,
  checkPublished.node.id,
  benchHooks.node.id,
];

new Entry(ci, 'on-push', { trigger: push(), roots });
new Entry(ci, 'on-pr', { trigger: changeRequest(), roots });
new Entry(ci, 'manual', { trigger: manual(), roots });

export default proj;
