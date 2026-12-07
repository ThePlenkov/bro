// Pure manifest surgery for pack-cli.ts — exported for tests.
// bro-msah5: entries for private workspace packages (mesh, query) must not
// reach the published manifest; they are bundled into dist, not on npm.
export type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

function dropEntries(
  deps: Record<string, string> | undefined,
  drop: (name: string) => boolean
): Record<string, string> | undefined {
  if (!deps) return undefined;
  return Object.fromEntries(Object.entries(deps).filter(([name]) => !drop(name)));
}

export function stripUnresolvableBrojectDeps(
  pkg: Manifest,
  isPrivateWorkspacePackage: (name: string) => boolean
): void {
  const devDeps = dropEntries(pkg.devDependencies, name => name.startsWith('@broject/'));
  if (devDeps) pkg.devDependencies = devDeps;
  const deps = dropEntries(
    pkg.dependencies,
    name => name.startsWith('@broject/') && isPrivateWorkspacePackage(name)
  );
  if (deps) pkg.dependencies = deps;
}
