import {
  Project,
  Pipeline,
  ShellStep,
  Entry,
  push,
  changeRequest,
  manual,
} from "@sverka/workflow";

const proj = new Project("bro");
const ci = new Pipeline(proj, "ci", {
  permissions: { contents: "read" },
});

// Generated artifacts must exist before any check runs.
const genPlugins = new ShellStep(ci, "gen-plugins", {
  command: "node scripts/gen-plugins.ts",
});
const build = new ShellStep(ci, "build", {
  command: "npm run build",
  dependsOn: [genPlugins.node.id],
});
const pack = new ShellStep(ci, "pack", {
  command: "npm run check:pack",
  dependsOn: [build.node.id],
});

const lint = new ShellStep(ci, "lint", {
  command: "npm run lint",
  dependsOn: [build.node.id],
  job: "verify",
});
const formatCheck = new ShellStep(ci, "format-check", {
  command: "npm run format:check",
  dependsOn: [build.node.id],
  job: "verify",
});
const test = new ShellStep(ci, "test", {
  command: "npm test",
  dependsOn: [build.node.id],
  job: "verify",
});

const checkEmbedded = new ShellStep(ci, "check-embedded", {
  command: "npm run check:embedded",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkCommandDocs = new ShellStep(ci, "check-command-docs", {
  command: "npm run check:command-docs",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkContract = new ShellStep(ci, "check-contract", {
  command: "npm run check:contract",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkConfigSchema = new ShellStep(ci, "check-config-schema", {
  command: "npm run check:config-schema",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkPlugins = new ShellStep(ci, "check-plugins", {
  command: "npm run check:plugins",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkDocs = new ShellStep(ci, "check-docs", {
  command: "npm run check:docs",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkCommandBoundaries = new ShellStep(ci, "check-command-boundaries", {
  command: "npm run check:command-boundaries",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkProviderNeutral = new ShellStep(ci, "check-provider-neutral", {
  command: "npm run check:provider-neutral",
  dependsOn: [build.node.id],
  job: "verify",
});
const checkOnboarding = new ShellStep(ci, "check-onboarding", {
  command: "npm run check:onboarding",
  dependsOn: [pack.node.id],
  job: "verify",
});
const checkPublished = new ShellStep(ci, "check-published", {
  command: "npm run check:published",
  dependsOn: [pack.node.id],
  job: "verify",
});
const benchHooks = new ShellStep(ci, "bench-hooks", {
  command: "node scripts/bench-hooks.ts --out hooks-latency.json --enforce",
  dependsOn: [build.node.id],
  job: "verify",
});

new Entry(ci, "on-push", {
  trigger: push(),
  roots: [lint.node.id, formatCheck.node.id, test.node.id, checkEmbedded.node.id, checkCommandDocs.node.id, checkContract.node.id, checkConfigSchema.node.id, checkPlugins.node.id, checkDocs.node.id, checkCommandBoundaries.node.id, checkProviderNeutral.node.id, checkOnboarding.node.id, checkPublished.node.id, benchHooks.node.id],
});
new Entry(ci, "on-pr", {
  trigger: changeRequest(),
  roots: [lint.node.id, formatCheck.node.id, test.node.id, checkEmbedded.node.id, checkCommandDocs.node.id, checkContract.node.id, checkConfigSchema.node.id, checkPlugins.node.id, checkDocs.node.id, checkCommandBoundaries.node.id, checkProviderNeutral.node.id, checkOnboarding.node.id, checkPublished.node.id, benchHooks.node.id],
});
new Entry(ci, "manual", {
  trigger: manual(),
  roots: [lint.node.id, formatCheck.node.id, test.node.id, checkEmbedded.node.id, checkCommandDocs.node.id, checkContract.node.id, checkConfigSchema.node.id, checkPlugins.node.id, checkDocs.node.id, checkCommandBoundaries.node.id, checkProviderNeutral.node.id, checkOnboarding.node.id, checkPublished.node.id, benchHooks.node.id],
});

export default proj;
