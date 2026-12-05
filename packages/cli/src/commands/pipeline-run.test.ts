/** `bro pipeline run` tests — the queue→runPipeline starter's CLI
 *  surface (specs/bro-qjji2.10.md): formula loading, customer resolution
 *  precedence, queue selection (explicit items vs the label scan),
 *  --limit, --engines module loading, --dry-run, and --json. The heavy
 *  lifting (dedup, runPipeline invocation, sidecar) is starter.test.ts;
 *  these tests pin the command's own contract. `--dry-run` exercises
 *  every resolution step without invoking runPipeline. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';
import { registerConnector, unregisterConnector } from '@broject/core';
import {
  appendCustomerRecord,
  appendJournalRow,
  customerChannelPath,
  delegationRecord,
  type JournalRow,
  loadPipelineFormula,
  pipelineDir,
  readCustomerFile,
  readJournalFile,
  resolveDelegation,
  SHIP_LINEAGE_CTX,
} from '@broject/pipeline';
import { runPipelineCommand } from './pipeline.ts';
import {
  git,
  hostFixture,
  initRepo,
  insideAsync,
  installFakeBd,
  writeHostState,
} from './testrepo.ts';

class Exit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`);
  }
}

/** Intercept process.exit + capture console output, AWAITING the
 *  command — `run` is the async verb (it returns a Promise the
 *  dispatcher awaits); accept/answer resolve synchronously and `await`
 *  is a no-op on them. CommandError is the dispatcher contract. */
async function exits(fn: () => unknown): Promise<{ code: number; err: string[]; out: string[] }> {
  const origExit = process.exit;
  const origErr = console.error;
  const origOut = console.log;
  const err: string[] = [];
  const out: string[] = [];
  console.error = (...a: unknown[]) => err.push(a.join(' '));
  console.log = (...a: unknown[]) => out.push(a.join(' '));
  process.exit = ((code?: number) => {
    throw new Exit(code ?? 0);
  }) as typeof process.exit;
  try {
    await fn();
    return { code: -1, err, out };
  } catch (e) {
    if (e instanceof Exit) {
      return { code: e.code, err, out };
    }
    if (e !== null && typeof e === 'object' && (e as { name?: unknown }).name === 'CommandError') {
      const ce = e as { code?: unknown; message?: unknown };
      if (ce.message) err.push(String(ce.message));
      return { code: typeof ce.code === 'number' ? ce.code : 1, err, out };
    }
    return { code: -1, err, out };
  } finally {
    process.exit = origExit;
    console.error = origErr;
    console.log = origOut;
  }
}

/** Session/customer env must not leak the dev's own badges into the
 *  signer chain or the customer chain — same isolation the sibling
 *  command tests apply. */
const SESSION_VARS = [
  'BRO_AGENT_ID',
  'BRO_SESSION_ID',
  'BRO_PIPELINE_KEY',
  'BRO_CUSTOMER',
  'BEADS_ACTOR',
  'BD_ACTOR',
];

async function cleanEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of SESSION_VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A minimal valid pipeline formula — one stage is enough for the
 *  command's resolution tests (dry-run never drives it). Shape matches
 *  the canonical spec formula: version, [limits], [[stages]] with
 *  name/engine/verdicts, [transitions] inline tables. */
const FORMULA = `version = 1

[limits]
in_flight = 1

[[stages]]
name = "capture"
engine = "learn"
verdicts = ["captured"]

[transitions]
capture = { captured = "end" }
`;

/** Write the formula into the repo and return its path. */
function seedFormula(main: string): string {
  const file = join(main, 'formula.toml');
  writeFileSync(file, FORMULA);
  return file;
}

/** A --engines fixture module — exports `engines` as a plain EngineMap
 *  (dry-run never invokes it). Written per-test into the repo. */
function seedEnginesModule(main: string, name = 'engines-fixture.ts'): string {
  const file = join(main, name);
  writeFileSync(file, `export const engines = { learn: () => ({ verdict: 'captured' }) };\n`);
  return file;
}

/** A --engines fixture exporting a (dir)=>EngineMap factory. */
function seedEnginesFactory(main: string): string {
  const file = join(main, 'engines-factory.ts');
  writeFileSync(
    file,
    `export const engines = (dir) => ({ learn: () => ({ verdict: 'captured' }) });\n`
  );
  return file;
}

describe('bro pipeline run', () => {
  test('--formula is required', async () => {
    const { root, main } = initRepo('bro-pipe-run-nof-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const r = await exits(() => runPipelineCommand(['run']));
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /--formula/);
      })
    );
  });

  test('an unreadable/bad formula is a usage error', async () => {
    const { root, main } = initRepo('bro-pipe-run-badf-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        writeFileSync(join(main, 'bad.toml'), 'this is not = = toml [[[', { flag: 'w' });
        const r = await exits(() =>
          runPipelineCommand(['run', '--formula', join(main, 'bad.toml'), '--dry-run'])
        );
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /--formula/);
      })
    );
  });

  test('customer-unresolved is a hard fail — nothing starts', async () => {
    const { root, main } = initRepo('bro-pipe-run-nocust-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        // every customer source must be empty: no --customer/BRO_CUSTOMER
        // (cleanEnv), bd config actor is unset (real bd → "(not set)"),
        // git user.name is blanked to '' (local-empty beats the global
        // ~/.gitconfig), and USER is unset — bdActor's whole chain ''
        git(['config', 'user.name', ''], main);
        const savedUser = process.env.USER;
        delete process.env.USER;
        try {
          const r = await exits(() =>
            runPipelineCommand([
              'run',
              '--formula',
              formula,
              '--engines',
              engines,
              '--dry-run',
              'fx-1',
            ])
          );
          assert.equal(r.code, 1);
          assert.match(r.err.join('\n'), /customer-unresolved/);
        } finally {
          if (savedUser === undefined) delete process.env.USER;
          else process.env.USER = savedUser;
        }
      })
    );
  });

  test('--customer resolves the recorded customer; explicit items would-start', async () => {
    const { root, main } = initRepo('bro-pipe-run-cust-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'petr',
            '--dry-run',
            '--json',
            'fx-1',
            'fx-2',
          ])
        );
        assert.equal(r.code, -1);
        const report = JSON.parse(r.out.join('\n')) as {
          customer?: string;
          dryRun: boolean;
          scanned: number;
          items: Array<{ item: string; action: string }>;
        };
        assert.equal(report.customer, 'petr');
        assert.equal(report.dryRun, true);
        assert.equal(report.scanned, 2);
        assert.deepEqual(
          report.items.map(i => i.action),
          ['would-start', 'would-start']
        );
      })
    );
  });

  test('BRO_CUSTOMER env resolves when --customer is absent; --customer wins', async () => {
    const { root, main } = initRepo('bro-pipe-run-envcust-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        process.env.BRO_CUSTOMER = 'env-cust';
        // env path
        const r1 = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--dry-run',
            '--json',
            'fx-1',
          ])
        );
        assert.equal((JSON.parse(r1.out.join('\n')) as { customer?: string }).customer, 'env-cust');
        // --customer overrides env
        const r2 = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'flag-cust',
            '--dry-run',
            '--json',
            'fx-1',
          ])
        );
        assert.equal(
          (JSON.parse(r2.out.join('\n')) as { customer?: string }).customer,
          'flag-cust'
        );
      })
    );
  });

  test('repeatable --item collects explicit ids alongside positionals', async () => {
    const { root, main } = initRepo('bro-pipe-run-items-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--dry-run',
            '--json',
            'fx-pos',
            '--item',
            'fx-a',
            '--item=fx-b',
          ])
        );
        const report = JSON.parse(r.out.join('\n')) as {
          items: Array<{ item: string; action: string }>;
        };
        assert.deepEqual(
          report.items.map(i => i.item),
          ['fx-pos', 'fx-a', 'fx-b']
        );
      })
    );
  });

  test('--limit bounds the candidates scanned', async () => {
    const { root, main } = initRepo('bro-pipe-run-limit-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--dry-run',
            '--json',
            '--limit',
            '2',
            'fx-1',
            'fx-2',
            'fx-3',
          ])
        );
        const report = JSON.parse(r.out.join('\n')) as { scanned: number };
        assert.equal(report.scanned, 2);
      })
    );
  });

  test('a malformed --limit is a usage error', async () => {
    const { root, main } = initRepo('bro-pipe-run-badlim-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--limit',
            'abc',
            'fx-1',
          ])
        );
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /--limit/);
      })
    );
  });

  test('--max-in-flight parses as a value flag — the item stays positional', async () => {
    const { root, main } = initRepo('bro-pipe-run-maxfly-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--max-in-flight',
            '2',
            '--dry-run',
            '--json',
            'fx-1',
          ])
        );
        assert.equal(r.code, -1);
        const report = JSON.parse(r.out.join('\n')) as { scanned: number };
        assert.equal(report.scanned, 1);
      })
    );
  });

  test('a malformed --max-in-flight is a usage error', async () => {
    const { root, main } = initRepo('bro-pipe-run-badfly-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--max-in-flight',
            '-1',
            'fx-1',
          ])
        );
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /--max-in-flight/);
      })
    );
  });

  test('--engines loads an EngineMap object', async () => {
    const { root, main } = initRepo('bro-pipe-run-eng-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--dry-run',
            '--json',
            'fx-1',
          ])
        );
        assert.equal(r.code, -1);
        assert.equal((JSON.parse(r.out.join('\n')) as { scanned: number }).scanned, 1);
      })
    );
  });

  test('--engines loads a (dir)=>EngineMap factory', async () => {
    const { root, main } = initRepo('bro-pipe-run-engf-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesFactory(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            engines,
            '--customer',
            'c',
            '--dry-run',
            '--json',
            'fx-1',
          ])
        );
        assert.equal(r.code, -1);
        assert.equal((JSON.parse(r.out.join('\n')) as { scanned: number }).scanned, 1);
      })
    );
  });

  test('--engines module with no engines export is a usage error', async () => {
    const { root, main } = initRepo('bro-pipe-run-noeng-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const bad = join(main, 'no-engines.ts');
        writeFileSync(bad, `export const other = 1;\n`);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            bad,
            '--customer',
            'c',
            '--dry-run',
            'fx-1',
          ])
        );
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /exports no 'engines'/);
      })
    );
  });

  test('--engines module that cannot be imported is a usage error', async () => {
    const { root, main } = initRepo('bro-pipe-run-badeng-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const r = await exits(() =>
          runPipelineCommand([
            'run',
            '--formula',
            formula,
            '--engines',
            join(main, 'missing.ts'),
            '--customer',
            'c',
            '--dry-run',
            'fx-1',
          ])
        );
        assert.equal(r.code, 2);
        assert.match(r.err.join('\n'), /--engines/);
      })
    );
  });

  test('empty queue → empty report, nothing started', async () => {
    const { root, main } = initRepo('bro-pipe-run-empty-');
    const { binDir, db } = installFakeBd(root, []);
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const savedPath = process.env.PATH;
        const savedDb = process.env.FAKE_BD_DB;
        process.env.PATH = `${binDir}:${savedPath ?? ''}`;
        process.env.FAKE_BD_DB = db;
        try {
          const r = await exits(() =>
            runPipelineCommand([
              'run',
              '--formula',
              formula,
              '--engines',
              engines,
              '--customer',
              'c',
              '--dry-run',
              '--json',
            ])
          );
          const report = JSON.parse(r.out.join('\n')) as { scanned: number; items: unknown[] };
          assert.equal(report.scanned, 0);
          assert.equal(report.items.length, 0);
        } finally {
          if (savedPath === undefined) delete process.env.PATH;
          else process.env.PATH = savedPath;
          if (savedDb === undefined) delete process.env.FAKE_BD_DB;
          else process.env.FAKE_BD_DB = savedDb;
        }
      })
    );
  });

  test('the label scan picks only pipeline-labeled ready beads', async () => {
    const { root, main } = initRepo('bro-pipe-run-label-');
    const { binDir, db } = installFakeBd(root, [
      {
        id: 'fx-pipe',
        title: 'queued',
        status: 'open',
        issue_type: 'task',
        priority: 1,
        created_at: '2026-01-01',
        labels: ['pipeline'],
      },
      {
        id: 'fx-other',
        title: 'not queued',
        status: 'open',
        issue_type: 'task',
        priority: 1,
        created_at: '2026-01-01',
        labels: ['other'],
      },
      {
        id: 'fx-nolabel',
        title: 'plain',
        status: 'open',
        issue_type: 'task',
        priority: 1,
        created_at: '2026-01-01',
      },
    ]);
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const formula = seedFormula(main);
        const engines = seedEnginesModule(main);
        const savedPath = process.env.PATH;
        const savedDb = process.env.FAKE_BD_DB;
        process.env.PATH = `${binDir}:${savedPath ?? ''}`;
        process.env.FAKE_BD_DB = db;
        try {
          const r = await exits(() =>
            runPipelineCommand([
              'run',
              '--formula',
              formula,
              '--engines',
              engines,
              '--customer',
              'c',
              '--dry-run',
              '--json',
            ])
          );
          const report = JSON.parse(r.out.join('\n')) as {
            items: Array<{ item: string; action: string }>;
          };
          // only the pipeline-labeled ready bead is a candidate
          assert.deepEqual(
            report.items.map(i => i.item),
            ['fx-pipe']
          );
        } finally {
          if (savedPath === undefined) delete process.env.PATH;
          else process.env.PATH = savedPath;
          if (savedDb === undefined) delete process.env.FAKE_BD_DB;
          else process.env.FAKE_BD_DB = savedDb;
        }
      })
    );
  });
});

describe('bro pipeline wake — scoped fix re-entry admission', () => {
  const WAKE_FORMULA = `version = 1

[limits]
in_flight = 4

[[stages]]
name = "intake"
engine = "intake"
verdicts = ["accepted"]

[[stages]]
name = "work"
engine = "fleet"
verdicts = ["done"]

[[stages]]
name = "verify"
engine = "e2e"
verdicts = ["verified", "failed", "redo"]

[transitions]
intake = { accepted = "work" }
work = { done = "verify" }
verify = { verified = "end", failed = "work", redo = "work" }
`;
  const FIX_NOTES = 'address the failed acceptance criteria — ac-1 evidence exits 1';
  const TS = '2026-01-01T00:00:00.000Z';

  interface WakeEvent {
    runId: string;
    fixRound: number | null;
    notes: string | null;
  }

  const seedEventsModule = (fx: { main: string; eventsFile: string }): string => {
    const file = join(fx.main, 'wake-engines-fixture.ts');
    writeFileSync(
      file,
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const eventsFile = ${JSON.stringify(fx.eventsFile)};
const read = () => existsSync(eventsFile) ? JSON.parse(readFileSync(eventsFile, 'utf8')) : [];
const record = (entry) => writeFileSync(eventsFile, JSON.stringify([...read(), entry]));
export const engines = {
  intake: () => ({ verdict: 'accepted' }),
  fleet: {
    invoke: (call) => {
      record({ runId: call.runId, fixRound: call.fixRound ?? null, notes: call.notes ?? null });
      return { verdict: 'done' };
    },
    recheck: () => undefined,
  },
  e2e: () => ({ verdict: 'verified' }),
};
`
    );
    return file;
  };

  interface SeedRow {
    runId: string;
    item: string;
    seq: number;
    stage: string;
    intent: string;
    verdict?: string;
    payload?: unknown;
    fixRound?: number;
    notes?: string;
    fixVerdicts?: string[];
    customer?: string;
    seedCtx?: Record<string, unknown>;
  }

  const appendRow = (row: SeedRow & { plane: string; sha: string }): void => {
    appendJournalRow(join(row.plane, `${row.runId}.journal.jsonl`), {
      run_id: row.runId,
      item: row.item,
      seq: row.seq,
      stage: row.stage,
      intent: row.intent,
      attempt: 1,
      ...(row.verdict !== undefined ? { verdict: row.verdict } : {}),
      ...(row.payload !== undefined ? { payload: row.payload } : {}),
      ...(row.fixRound !== undefined ? { fix_round: row.fixRound } : {}),
      ...(row.notes !== undefined ? { notes: row.notes } : {}),
      ...(row.fixVerdicts !== undefined ? { fix_verdicts: row.fixVerdicts } : {}),
      ...(row.customer !== undefined ? { customer: row.customer } : {}),
      ...(row.seedCtx !== undefined ? { seed_ctx: row.seedCtx } : {}),
      formula_sha: row.sha,
      ts: TS,
    });
  };

  const BASE_ROWS: SeedRow[] = [
    {
      runId: 'run-fix',
      item: 'fx-fix',
      seq: 1,
      stage: 'work',
      intent: 'spawn',
      verdict: 'done',
    },
    {
      runId: 'run-fix',
      item: 'fx-fix',
      seq: 2,
      stage: 'verify',
      intent: 'verify',
      verdict: 'failed',
      payload: { notes: FIX_NOTES },
    },
    {
      runId: 'run-fresh',
      item: 'fx-fresh',
      seq: 1,
      stage: 'intake',
      intent: 'spec',
      verdict: 'accepted',
    },
  ];

  const seedWakePlane = (fx: { main: string }, rows: SeedRow[] = BASE_ROWS): string => {
    const formulaFile = join(fx.main, 'wake-formula.toml');
    writeFileSync(formulaFile, WAKE_FORMULA);
    const sha = loadPipelineFormula(formulaFile).sha;
    const plane = pipelineDir({ dir: fx.main });
    assert.ok(plane !== null);
    mkdirSync(plane, { recursive: true });
    for (const runId of new Set(rows.map(row => row.runId))) {
      writeFileSync(join(plane, `${runId}.formula.toml`), WAKE_FORMULA);
    }
    for (const row of rows) {
      appendRow({ ...row, plane, sha });
    }
    return plane;
  };

  const fixedWorkRow = (row: JournalRow): boolean =>
    [
      row.stage === 'work',
      row.fix_round === 1,
      row.notes === FIX_NOTES,
      row.verdict === 'done',
    ].every(Boolean);

  const assertWakeOutcome = (fx: { plane: string; eventsFile: string }): void => {
    assert.equal(existsSync(fx.eventsFile), true);
    const events = JSON.parse(readFileSync(fx.eventsFile, 'utf8')) as WakeEvent[];
    assert.deepEqual(events, [{ runId: 'run-fix', fixRound: 1, notes: FIX_NOTES }]);
    const fixRows = readJournalFile(join(fx.plane, 'run-fix.journal.jsonl'));
    assert.ok(fixRows.some(fixedWorkRow));
    const freshRows = readJournalFile(join(fx.plane, 'run-fresh.journal.jsonl'));
    assert.ok(freshRows.some(row => row.alert === 'admission-unavailable'));
  };

  const scenarioRow = (
    runId: string,
    seq: number,
    stage: 'work' | 'verify',
    fields: Partial<SeedRow>
  ): SeedRow => ({
    runId,
    item: `fx-${runId.slice(4)}`,
    seq,
    stage,
    intent: stage === 'work' ? 'spawn' : 'verify',
    ...fields,
  });

  const continuationRows = (): SeedRow[] => [
    scenarioRow('run-continued', 1, 'work', { verdict: 'done' }),
    scenarioRow('run-continued', 2, 'verify', {
      verdict: 'failed',
      payload: { notes: FIX_NOTES },
    }),
    scenarioRow('run-continued', 3, 'work', { fixRound: 1, notes: FIX_NOTES }),
    scenarioRow('run-forged', 1, 'work', { fixRound: 1, notes: FIX_NOTES }),
  ];

  const customRows = (custom: string[]): SeedRow[] => [
    scenarioRow('run-custom', 1, 'work', { verdict: 'done', fixVerdicts: custom }),
    scenarioRow('run-custom', 2, 'verify', {
      verdict: 'redo',
      payload: { notes: FIX_NOTES },
      fixVerdicts: custom,
    }),
    scenarioRow('run-excluded', 1, 'work', { verdict: 'done', fixVerdicts: custom }),
    scenarioRow('run-excluded', 2, 'verify', {
      verdict: 'failed',
      payload: { notes: FIX_NOTES },
      fixVerdicts: custom,
    }),
  ];

  const runWakeRows = async (main: string, rows: SeedRow[]) => {
    const plane = seedWakePlane({ main }, rows);
    const eventsFile = join(main, 'wake-events.json');
    const engines = seedEventsModule({ main, eventsFile });
    const r = await exits(() => runPipelineCommand(['wake', '--engines', engines, '--json']));
    assert.equal(r.code, -1);
    return { plane, events: JSON.parse(readFileSync(eventsFile, 'utf8')) as WakeEvent[] };
  };

  test('a verify-failed fix round re-enters work admitted; a fresh spawn still needs the marker', async () => {
    const { root, main } = initRepo('bro-pipe-wake-fix-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const plane = seedWakePlane({ main });
        const eventsFile = join(main, 'wake-events.json');
        const engines = seedEventsModule({ main, eventsFile });
        const r = await exits(() => runPipelineCommand(['wake', '--engines', engines, '--json']));
        assert.equal(r.code, -1);
        assertWakeOutcome({ plane, eventsFile });
      })
    );
  });

  test('a continuation needs an earlier mint — a bare fix_round tail stays unadmitted', async () => {
    const { root, main } = initRepo('bro-pipe-wake-forge-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const outcome = await runWakeRows(main, continuationRows());
        assert.deepEqual(outcome.events, [
          { runId: 'run-continued', fixRound: 1, notes: FIX_NOTES },
        ]);
        const forgedRows = readJournalFile(join(outcome.plane, 'run-forged.journal.jsonl'));
        assert.ok(forgedRows.some(row => row.alert === 'admission-unavailable'));
        assert.equal(
          outcome.events.some(event => event.runId === 'run-forged'),
          false
        );
      })
    );
  });

  test('journaled custom fix verdicts drive re-entry; an excluded default verdict does not', async () => {
    const { root, main } = initRepo('bro-pipe-wake-custom-fix-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const outcome = await runWakeRows(main, customRows(['redo']));
        assert.deepEqual(outcome.events, [{ runId: 'run-custom', fixRound: 1, notes: FIX_NOTES }]);
        const excludedRows = readJournalFile(join(outcome.plane, 'run-excluded.journal.jsonl'));
        assert.ok(excludedRows.some(row => row.alert === 'admission-unavailable'));
        assert.equal(
          excludedRows.some(row => row.stage === 'work' && row.verdict === 'done' && row.seq > 2),
          false
        );
      })
    );
  });

  interface WakeInheritanceFixture {
    main: string;
    key: string;
  }

  const appendParentJudgeGrant = (fixture: WakeInheritanceFixture): void => {
    const parentFile = customerChannelPath({ dir: fixture.main, runId: 'ship1' });
    assert.ok(parentFile !== null);
    appendCustomerRecord(
      parentFile,
      delegationRecord({
        runId: 'ship1',
        item: 'bro-epic',
        spec: { delegate: 'judge' },
        by: 'alice',
        key: fixture.key,
      })
    );
  };

  const assertWakeInherited = (fixture: WakeInheritanceFixture): void => {
    const childFile = customerChannelPath({ dir: fixture.main, runId: 'ship1.s1.0' });
    assert.ok(childFile !== null);
    const rows = readCustomerFile(childFile);
    assert.equal(rows.length, 1, 'wake wrote exactly one child-scoped derivative');
    assert.equal(
      resolveDelegation(rows, {
        runId: 'ship1.s1.0',
        item: 'bro-s1',
        stage: 'verify',
        customer: 'alice',
        key: fixture.key,
      }).status,
      'active'
    );
  };

  test('a directly woken ship child inherits the parent grant before resume', async () => {
    const { root, main } = initRepo('bro-pipe-wake-inherit-');
    await insideAsync(main, root, () =>
      cleanEnv(async () => {
        const key = 'k'.repeat(32);
        process.env.BRO_PIPELINE_KEY = key;
        seedWakePlane({ main }, [
          {
            runId: 'ship1.s1.0',
            item: 'bro-s1',
            seq: 1,
            stage: 'work',
            intent: 'spawn',
            verdict: 'done',
            customer: 'alice',
            seedCtx: {
              [SHIP_LINEAGE_CTX]: { run: 'ship1', item: 'bro-epic' },
            },
          },
        ]);
        const fixture = { main, key };
        appendParentJudgeGrant(fixture);
        const eventsFile = join(main, 'wake-events.json');
        const engines = seedEventsModule({ main, eventsFile });
        const r = await exits(() => runPipelineCommand(['wake', '--engines', engines, '--json']));
        assert.equal(r.code, -1);
        assertWakeInherited(fixture);
      })
    );
  });
});

describe('bro pipeline wake — production act-gate PR probe (bro-l42lx.25)', () => {
  const PR_WAKE_FORMULA = `version = 1

[limits]
in_flight = 1

[[stages]]
name = "work"
engine = "fleet"
verdicts = ["done"]

[[stages]]
name = "merge"
engine = "act-gate"
verdicts = ["landed", "blocked", "dropped"]

[transitions]
work = { done = "merge" }
merge = { landed = "end", blocked = "work", dropped = "close" }
`;
  const TS = '2026-01-01T00:00:00.000Z';

  const seedPendingMerge = (main: string): { formula: string; journal: string } => {
    const formula = join(main, 'pr-wake-formula.toml');
    writeFileSync(formula, PR_WAKE_FORMULA);
    const sha = loadPipelineFormula(formula).sha;
    const plane = pipelineDir({ dir: main });
    assert.ok(plane !== null);
    mkdirSync(plane, { recursive: true });
    const journal = join(plane, 'run-pr.journal.jsonl');
    const row = {
      run_id: 'run-pr',
      item: 'fx-pr',
      stage: '',
      intent: '',
      seq: 0,
      attempt: 1,
      formula_sha: sha,
      ts: TS,
    };
    appendJournalRow(journal, {
      ...row,
      seq: 1,
      stage: 'work',
      intent: 'spawn',
      verdict: 'done',
      payload: { pr: 7 },
    });
    appendJournalRow(journal, { ...row, seq: 2, stage: 'merge', intent: 'gate' });
    return { formula, journal };
  };

  const wakeReport = async (formula: string): Promise<{ action?: string; detail?: string }> => {
    const r = await exits(() => runPipelineCommand(['wake', '--formula', formula, '--json']));
    assert.equal(r.code, -1, r.err.join('\n'));
    const report = JSON.parse(r.out.join('\n')) as {
      runs: Array<{ action?: string; detail?: string }>;
    };
    return report.runs[0] ?? {};
  };

  const registerWakeHost = async (main: string): Promise<() => void> => {
    type Connector = Parameters<typeof registerConnector>[0];
    const plugin = (await import(pathToFileURL(join(main, 'fakehost.ts')).href)) as {
      default: { connectors: Connector[] };
    };
    const source = plugin.default.connectors[0];
    assert.ok(source !== undefined);
    const connector = { ...source, name: 'pipewake-host' };
    registerConnector(connector);
    writeFileSync(
      join(main, 'bro.config.json'),
      JSON.stringify({
        connectors: { reviews: connector.name },
        act: { reviewSettleMinutes: 0 },
      })
    );
    return () => unregisterConnector(connector.name);
  };

  type WakeJournalRow = ReturnType<typeof readJournalFile>[number];
  const mergeVerdictRow = (row: WakeJournalRow): boolean =>
    row.seq === 2 && row.stage === 'merge' && row.verdict !== undefined;

  const assertMergeLanding = (paths: { journal: string; hostState: string }): void => {
    const merge = readJournalFile(paths.journal).find(mergeVerdictRow);
    assert.ok(merge);
    assert.equal(merge.verdict, 'landed');
    const payload = merge.payload as Record<string, unknown>;
    assert.deepEqual(
      {
        pr: payload.pr,
        state: payload.state,
        headSha: payload.headSha,
        mergeSha: payload.mergeSha,
      },
      { pr: 7, state: 'MERGED', headSha: 'abc123', mergeSha: 'merge-abc123' }
    );
    const host = JSON.parse(readFileSync(paths.hostState, 'utf8')) as {
      events: Array<{ merge?: number }>;
      mergeOpts: Array<{ pr: number; opts: Record<string, unknown> }>;
    };
    assert.ok(
      host.events.some(e => e.merge === 7),
      'the green gate performed the merge'
    );
    assert.deepEqual(host.mergeOpts, [
      {
        pr: 7,
        opts: { method: 'squash', expectedHeadSha: 'abc123', deleteBranch: true, admin: false },
      },
    ]);
  };

  test('a pending merge intent waits while act is settling and resumes when settled', async () => {
    const fx = hostFixture('bro-pipe-wake-pr-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [{ name: 'ci', state: 'PENDING', bucket: 'pending' }],
            threads: [],
          });

          const waiting = await wakeReport(seeded.formula);
          assert.equal(waiting.action, 'waiting', JSON.stringify(waiting));
          assert.match(String(waiting.detail), /PR still settling/);
          assert.equal(readJournalFile(seeded.journal).length, 2, 'no blind resume row');

          writeHostState(fx.hostState, { checks: [], threads: [] });
          rmSync(join(fx.main, '.git', 'bro', 'act-state'), { recursive: true, force: true });
          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'woken');
          assertMergeLanding({ journal: seeded.journal, hostState: fx.hostState });
        })
      );
    } finally {
      unregister();
    }
  });

  test('gate drift inside the merge critical section refuses loudly instead of landing blind', async () => {
    const fx = hostFixture('bro-pipe-wake-merge-drift-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [],
            threads: [],
            readQueues: {
              meta: [{ headSha: 'abc123' }, { headSha: 'def456' }],
            },
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'failed', JSON.stringify(woken));
          assert.match(woken.detail ?? '', /gate state moved before the pinned merge/);
          assert.ok(
            readJournalFile(seeded.journal).every(
              row => !(row.stage === 'merge' && row.verdict === 'landed')
            ),
            'a moved head must never read as landed'
          );
          const host = JSON.parse(readFileSync(fx.hostState, 'utf8')) as {
            events?: Array<{ merge?: number }>;
          };
          assert.equal(host.events?.some(e => e.merge === 7) ?? false, false);
        })
      );
    } finally {
      unregister();
    }
  });

  test('a merge refusal fails the wake honestly and never journals landed for an open PR', async () => {
    const fx = hostFixture('bro-pipe-wake-merge-fail-');
    const unregister = await registerWakeHost(fx.main);
    try {
      await insideAsync(fx.main, fx.root, () =>
        cleanEnv(async () => {
          const seeded = seedPendingMerge(fx.main);
          writeHostState(fx.hostState, {
            prState: 'OPEN',
            checks: [],
            threads: [],
            mergeError: 'merge conflict: head moved under the gate',
          });

          const woken = await wakeReport(seeded.formula);
          assert.equal(woken.action, 'failed', JSON.stringify(woken));
          assert.match(woken.detail ?? '', /merge conflict/);
          assert.ok(
            readJournalFile(seeded.journal).every(
              row => !(row.stage === 'merge' && row.verdict === 'landed')
            ),
            'a failed merge must never read as landed'
          );
          // the refusal text can only come from the host merge seam —
          // the wake's failed row is the customer-visible crash path
        })
      );
    } finally {
      unregister();
    }
  });
});
