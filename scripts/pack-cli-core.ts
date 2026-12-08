// Pure manifest surgery for pack-cli.ts — exported for tests.
// bro-msah5: workspace-package entries must not reach the published
// manifest. tsdown inlines every @broject/* import into dist (noExternal),
// so a runtime entry is pure duplicate weight — and a release-version pin
// (^x.y.z of the release in flight) cannot resolve on npm until the release
// itself publishes, making the artifact uninstallable in the release window
// (the v0.3.2 ETARGET on @broject/act). Private or public, a workspace dep
// in the manifest is a leak.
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
  isWorkspacePackage: (name: string) => boolean
): void {
  const devDeps = dropEntries(pkg.devDependencies, name => name.startsWith('@broject/'));
  if (devDeps) pkg.devDependencies = devDeps;
  const deps = dropEntries(
    pkg.dependencies,
    name => name.startsWith('@broject/') && isWorkspacePackage(name)
  );
  if (deps) pkg.dependencies = deps;
}
