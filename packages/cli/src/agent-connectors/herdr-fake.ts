/** Shared test support for fakes that drive the `herdr` CLI surface —
 *  a plain module (not *.test.ts): imported by test files only, never
 *  in a tsdown entry, so it never ships. SonarCloud counts fixture
 *  clones as duplication on new code (the testrepo.ts header rule);
 *  these helpers are the single declared copy. */
import { readFileSync } from 'node:fs';

/** Bind env keys for one call — fakes read them per call, so a fixture
 *  only needs them inside its window. */
export function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  try {
    Object.assign(process.env, env);
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** The fake bin's call log — one JSON argv line per invocation. */
export function callsOf(log: string): string[][] {
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as string[]);
}
