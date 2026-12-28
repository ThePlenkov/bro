/** Shared test support for fakes that drive the `herdr` CLI surface —
 *  a plain module (not *.test.ts): imported by test files only, never
 *  in a tsdown entry, so it never ships. SonarCloud counts fixture
 *  clones as duplication on new code (the testrepo.ts header rule);
 *  these helpers are the single declared copy. */
import { readFileSync } from 'node:fs';

/** Apply an env map — `undefined` deletes the key. Shared by the bind
 *  and the restore so the loop body lives once. process.env is a
 *  dynamic-keyed bag by contract; the keys here are the test's own
 *  literal env-map keys, never external input. */
const putEnv = (env: Record<string, string | undefined>): void => {
  for (const [k, v] of Object.entries(env)) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete, security/detect-object-injection -- process.env is dynamic-keyed by contract; keys are the test fixture's own literal env-map keys
    if (v === undefined) delete process.env[k];
    // eslint-disable-next-line security/detect-object-injection -- same bounded, fixture-owned key set
    else process.env[k] = v;
  }
};

/** Bind env keys for one call — fakes read them per call, so a fixture
 *  only needs them inside its window. Async-aware: when fn returns a
 *  promise the env stays bound until it settles — restoring on the
 *  synchronous return would unbind the vars before the async work
 *  (and its spawned fake-bin children) ever read them. */
export function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    // eslint-disable-next-line security/detect-object-injection -- same fixture-owned key set as putEnv
    saved[k] = process.env[k];
  }
  putEnv(env);
  let out: T;
  try {
    out = fn();
  } catch (error) {
    putEnv(saved);
    throw error;
  }
  if (out instanceof Promise) {
    return out.finally(() => putEnv(saved)) as T;
  }
  putEnv(saved);
  return out;
}

/** The fake bin's call log — one JSON argv line per invocation. */
export function callsOf(log: string): string[][] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- log is the test fixture's own per-test path under its mkdtemp root; the call log is the assertion subject
  return readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as string[]);
}
