// Pure manifest surgery for pack-cli.ts — exported for tests.
// Rule: published metadata must never reference a workspace package npm
// cannot resolve. Every @broject/* devDep is workspace-only (tsdown bundles
// them into dist). A @broject/* runtime dep whose workspace package is
// private (never published — mesh, query) is likewise bundled into dist,
// so the entry must not reach the published manifest either; a public
// @broject/* runtime dep is resolvable and stays.
export type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

export function stripUnresolvableBrojectDeps(
  pkg: Manifest,
  isPrivateWorkspacePackage: (name: string) => boolean
): void {
  for (const k of Object.keys(pkg.devDependencies ?? {})) {
    if (k.startsWith('@broject/')) delete pkg.devDependencies![k];
  }
  for (const k of Object.keys(pkg.dependencies ?? {})) {
    if (k.startsWith('@broject/') && isPrivateWorkspacePackage(k)) {
      delete pkg.dependencies![k];
    }
  }
}
