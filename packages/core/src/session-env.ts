/** Session environment variables are provider capabilities, not core policy.
 *
 * Core always understands BRO_SESSION_ID and the standard host variables.
 * Provider packages register their native marker while they are loaded.
 */
const providerSessionEnv = new Set<string>();

export function registerSessionEnv(name: string): () => void {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
    throw new Error(`invalid session environment variable name: ${name}`);
  }
  providerSessionEnv.add(name);
  return () => providerSessionEnv.delete(name);
}

export function sessionEnvNames(): readonly string[] {
  return [...providerSessionEnv];
}
