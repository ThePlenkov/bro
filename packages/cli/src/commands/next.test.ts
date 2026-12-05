import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { applyNextPlan, projectPrefix, runNextCommand } from './next.ts';
import { parseNextPlan } from './next-plan.ts';

/** A scripted `bd` on PATH — PATH lookup is the exec contract. `ready`
 *  emits FAKE_BD_READY and logs its argv into FAKE_BD_LOG; `update`
 *  records claims into FAKE_BD_LOG, and fails for ids in
 *  FAKE_BD_CLAIM_FAIL (simulates a raced-away bead). `config get
 *  issue_prefix` echoes FAKE_BD_PREFIX, "(not set)" when unset. `show`
 *  reports issue_type=epic for ids matching FAKE_BD_EPIC_PARENTS. */
const FAKE_BD = `#!/bin/sh
case "$1" in
  --version) echo 'bd 0.0' ;;
  list) echo '[]' ;;
  info) echo '{"schema_version":1}' ;;
  ready) echo "$@" >> "$FAKE_BD_READY_LOG"; cat "$FAKE_BD_READY" ;;
  config)
    if [ -n "$FAKE_BD_CONFIG_FAIL" ]; then exit 1; fi
    case "$3" in
      issue_prefix) echo "\${FAKE_BD_PREFIX:-issue_prefix (not set)}" ;;
      actor)
        if [ -n "$FAKE_BD_ACTOR_FAIL" ]; then exit 0; fi
        echo "actor = fake-actor" ;;
      *) echo "$3 (not set)" ;;
    esac ;;
  show)
    if [ -n "$FAKE_BD_SHOW_FAIL" ]; then
      case "$2" in *$FAKE_BD_SHOW_FAIL*) exit 1 ;; esac
    fi
    status=open
    assignee=
    if grep -qx "$2" "$FAKE_BD_CLAIMED" 2>/dev/null; then
      status=in_progress
      assignee=fake-actor
    fi
    if [ -n "$FAKE_BD_CLAIM_FAIL" ]; then
      case "$2" in *$FAKE_BD_CLAIM_FAIL*) status=in_progress ;; esac
    fi
    type=task
    if [ -n "$FAKE_BD_EPIC_PARENTS" ]; then
      case "$2" in *$FAKE_BD_EPIC_PARENTS*) type=epic ;; esac
    fi
    if [ -n "$FAKE_BD_FOREIGN" ]; then
      case "$2" in *$FAKE_BD_FOREIGN*) status=open; assignee=other-agent ;; esac
    fi
    echo '[{"id":"'$2'","status":"'$status'","assignee":"'$assignee'","issue_type":"'$type'"}]' ;;
  update)
    if [ -n "$FAKE_BD_CLAIM_FAIL" ]; then
      case "$2" in *$FAKE_BD_CLAIM_FAIL*) echo "$FAKE_BD_CLAIM_ERROR" >&2; exit 1 ;; esac
    fi
    if [ -n "$FAKE_BD_UPDATE_FAIL" ]; then
      case "$2" in *$FAKE_BD_UPDATE_FAIL*) echo 'db locked' >&2; exit 1 ;; esac
    fi
    if [ "$3" = "--claim" ]; then echo "$2" >> "$FAKE_BD_CLAIMED"; fi
    echo "$@" >> "$FAKE_BD_LOG" ;;
esac
`;

const MIXED = [
  {
    id: 'b-gate',
    title: 'HUMAN GATE — pick one',
    status: 'open',
    priority: 1,
    issue_type: 'task',
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'b-epic',
    title: 'big epic',
    status: 'open',
    priority: 1,
    issue_type: 'epic',
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'b-mol',
    title: 'mol step',
    status: 'open',
    priority: 1,
    issue_type: 'task',
    parent: 'm-1',
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'b-newer',
    title: 'newer task',
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-01-03T00:00:00Z',
  },
  {
    id: 'b-older',
    title: 'older task',
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-01-02T00:00:00Z',
  },
];

const GATED = [MIXED[0], MIXED[1], MIXED[2]];

/** Unblocking-leverage ordering (spec bro-fgmf5): same-priority beads
 *  rank by dependent_count before age — `bd ready --json` carries the
 *  counts already; a row that omits the field reads as zero leverage.
 *  Input order is deliberately shuffled so sort stability can't mask a
 *  wrong comparator. */
const LEVERAGE = [
  {
    id: 'b-zero',
    title: 'explicit zero leverage, newest of the tier',
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-01-04T00:00:00Z',
    dependent_count: 0,
  },
  {
    id: 'b-deep',
    title: 'unblocks many but low priority',
    status: 'open',
    priority: 4,
    issue_type: 'task',
    created_at: '2026-01-02T00:00:00Z',
    dependent_count: 9,
  },
  {
    id: 'b-old',
    title: 'oldest, dependent_count absent — reads as zero',
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'b-leveraged',
    title: 'unblocks three waiting beads',
    status: 'open',
    priority: 2,
    issue_type: 'task',
    created_at: '2026-01-03T00:00:00Z',
    dependent_count: 3,
  },
];

/** Malformed counts read as zero leverage — bd's JSON is untyped at the
 *  boundary, so a string or fractional `dependent_count` must never NaN
 *  the comparator or outrank a real count. */
const MALFORMED = [
  {
    id: 'b-str',
    title: 'string count, oldest',
    status: 'open',
    priority: 1,
    issue_type: 'task',
    created_at: '2026-01-01T00:00:00Z',
    dependent_count: 'many',
  },
  {
    id: 'b-frac',
    title: 'fractional count',
    status: 'open',
    priority: 1,
    issue_type: 'task',
    created_at: '2026-01-02T00:00:00Z',
    dependent_count: 2.9,
  },
  {
    id: 'b-real',
    title: 'one real dependent, newest',
    status: 'open',
    priority: 1,
    issue_type: 'task',
    created_at: '2026-01-03T00:00:00Z',
    dependent_count: 1,
  },
];

interface Captured {
  lines: string[];
  claims: string;
  /** argv of every `bd ready` invocation — one line per call */
  readyArgs: string;
}

/** Point-assign a process.env map, returning the prior values to
 *  restore — undefined deletes the key, matching the flag semantics
 *  the fake reads. */
function applyEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return prev;
}

function withFakeBd(
  ready: unknown[],
  fn: (c: Captured) => Promise<void>,
  claimFail = '',
  updateFail = '',
  prefix = '',
  epicParents = '',
  foreign = '',
  actorFail = false,
  claimError = '',
  showFail = ''
): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bro-fake-bd-'));
    writeFileSync(join(dir, 'bd'), FAKE_BD);
    chmodSync(join(dir, 'bd'), 0o755);
    writeFileSync(join(dir, 'ready.json'), JSON.stringify(ready));
    writeFileSync(join(dir, 'claimed.log'), '');
    const log = join(dir, 'claims.log');
    // the env the fake reads — one map applied uniformly; '' flag
    // params delete the key instead of smuggling an empty value
    const env: Record<string, string | undefined> = {
      PATH: `${dir}:${process.env.PATH}`,
      FAKE_BD_READY: join(dir, 'ready.json'),
      FAKE_BD_LOG: log,
      FAKE_BD_CLAIMED: join(dir, 'claimed.log'),
      FAKE_BD_READY_LOG: join(dir, 'ready.log'),
      FAKE_BD_CLAIM_FAIL: claimFail,
      FAKE_BD_UPDATE_FAIL: updateFail,
      FAKE_BD_PREFIX: prefix === '' ? undefined : prefix,
      FAKE_BD_EPIC_PARENTS: epicParents === '' ? undefined : epicParents,
      FAKE_BD_FOREIGN: foreign === '' ? undefined : foreign,
      FAKE_BD_CONFIG_FAIL: undefined,
      FAKE_BD_ACTOR_FAIL: actorFail ? '1' : undefined,
      FAKE_BD_CLAIM_ERROR: claimError === '' ? undefined : claimError,
      FAKE_BD_SHOW_FAIL: showFail === '' ? undefined : showFail,
    };
    const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      await fn({
        lines,
        get claims() {
          return existsSync(log) ? readFileSync(log, 'utf8') : '';
        },
        get readyArgs() {
          const rl = join(dir, 'ready.log');
          return existsSync(rl) ? readFileSync(rl, 'utf8') : '';
        },
      });
    } finally {
      console.log = orig;
      applyEnv(prev);
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe('bro next', () => {
  it(
    'claims the oldest top-priority task, skipping gates/epics/mol steps',
    withFakeBd(MIXED, async c => {
      await runNextCommand([]);
      assert.match(c.lines[0], /→ b-older.*\(claimed\)/);
      assert.match(c.claims, /b-older --claim/);
      assert.match(c.lines.join('\n'), /gate: b-gate/);
      assert.match(c.lines.join('\n'), /epic: b-epic/);
      assert.match(c.lines.join('\n'), /convoy: 1 molecule step/);
      assert.doesNotMatch(c.lines.join('\n'), /b-mol.*claimed/);
    })
  );

  it(
    '--list shows the queue without claiming',
    withFakeBd(MIXED, async c => {
      await runNextCommand(['--list']);
      assert.match(c.lines[0], /→ b-older/);
      assert.doesNotMatch(c.lines[0], /claimed/);
      assert.equal(c.claims, '');
    })
  );

  it(
    'surfaces unblocking leverage on the pick line',
    withFakeBd(LEVERAGE, async c => {
      await runNextCommand(['--list']);
      assert.match(c.lines[0], /→ b-leveraged/);
      assert.match(c.lines[0], /unblocks 3/);
      assert.equal(c.claims, '');
    })
  );

  it(
    '--json emits state + bead + skips',
    withFakeBd(MIXED, async c => {
      await runNextCommand(['--list', '--json']);
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.state, 'task');
      assert.equal(r.bead.id, 'b-older');
      assert.equal(r.gates[0].id, 'b-gate');
      assert.equal(r.epics[0].id, 'b-epic');
      assert.equal(r.moleculeSteps, 1);
      assert.equal(r.queue, 2);
    })
  );

  it(
    'a raced-away claim falls through to the next candidate',
    withFakeBd(
      MIXED,
      async c => {
        await runNextCommand([]);
        assert.match(c.lines[0], /→ b-newer.*\(claimed\)/);
        assert.match(c.claims, /b-newer --claim/);
      },
      'b-older'
    )
  );

  it(
    'an open row pinned to a foreign holder is skipped, not fatal (bro-c955a)',
    withFakeBd(
      MIXED,
      async c => {
        // b-older refuses the claim (bd pins the assignee) yet still
        // reads open+foreign — the half-state that wedged the loop;
        // the pick must fall through, not throw
        await runNextCommand([]);
        assert.match(c.lines[0], /→ b-newer.*\(claimed\)/);
      },
      'b-older',
      '',
      '',
      '',
      'b-older'
    )
  );

  it(
    'an already-assigned claim error skips without a contended re-read',
    withFakeBd(
      MIXED,
      async c => {
        await runNextCommand([]);
        assert.match(c.lines[0], /→ b-newer.*\(claimed\)/);
      },
      'b-older',
      '',
      '',
      '',
      'b-older',
      false,
      'already assigned to other-agent',
      'b-older'
    )
  );

  it(
    'an open foreign pin skips even when actor resolution is unavailable',
    withFakeBd(
      MIXED,
      async c => {
        await runNextCommand([]);
        assert.match(c.lines[0], /→ b-newer.*\(claimed\)/);
      },
      'b-older',
      '',
      '',
      '',
      'b-older',
      true
    )
  );

  it(
    'a claim failure that is not a race surfaces instead of skipping',
    withFakeBd(
      MIXED,
      async () => {
        // claim fails but the bead is still open — an outage, not a
        // race; it must surface, not silently drain the queue
        await assert.rejects(runNextCommand([]));
      },
      '',
      'b-older'
    )
  );

  it(
    'reports gated when only gates/epics/mol steps remain',
    withFakeBd(GATED, async c => {
      await runNextCommand(['--json']);
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.state, 'gated');
      assert.equal(r.bead, undefined);
      assert.equal(r.queue, 0);
    })
  );

  it(
    'reports idle on an empty backlog',
    withFakeBd([], async c => {
      await runNextCommand(['--json']);
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.state, 'idle');
    })
  );

  it(
    'excludes coordination primitives bd-side via --exclude-label',
    withFakeBd(MIXED, async c => {
      await runNextCommand(['--list']);
      // the label filter must reach bd itself — a shared queue's
      // semaphores are filtered before classification ever sees them
      assert.match(c.readyArgs, /^ready --exclude-label gt:slot --json$/m);
    })
  );

  it(
    'scopes the queue to issue_prefix — foreign beads are reported, never claimed',
    withFakeBd(
      [
        {
          id: 'other-x',
          title: 'foreign task',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'other-merge-slot',
          title: 'foreign merge slot',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
        ...MIXED,
      ],
      async c => {
        await runNextCommand(['--json']);
        const r = JSON.parse(c.lines.join('\n'));
        // the foreign beads outrank b-older by priority — yet only the
        // project bead may be picked
        assert.equal(r.bead.id, 'b-older');
        assert.equal(r.foreign, 2);
        assert.match(c.claims, /b-older --claim/);
        assert.doesNotMatch(c.claims, /other-/);
      },
      '',
      '',
      'b'
    )
  );

  it(
    'a foreign-only queue is gated, not idle',
    withFakeBd(
      [
        {
          id: 'other-x',
          title: 'foreign task',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      async c => {
        await runNextCommand(['--json']);
        const r = JSON.parse(c.lines.join('\n'));
        assert.equal(r.state, 'gated');
        assert.equal(r.foreign, 1);
      },
      '',
      '',
      'b'
    )
  );

  it(
    'epic children are claimable; only non-epic parents stay molecule steps',
    withFakeBd(
      [
        {
          id: 'b-echild',
          title: 'epic child',
          parent: 'b-epic-x',
          status: 'open',
          priority: 2,
          issue_type: 'task',
          created_at: '2026-01-02T00:00:00Z',
        },
        {
          id: 'b-mol2',
          title: 'real mol step',
          parent: 'm-9',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      async c => {
        await runNextCommand(['--json']);
        const r = JSON.parse(c.lines.join('\n'));
        // b-mol2 outranks b-echild by priority but its parent is not an
        // epic — the epic child wins, the mol step stays convoy-owned
        assert.equal(r.bead.id, 'b-echild');
        assert.equal(r.moleculeSteps, 1);
        assert.match(c.claims, /b-echild --claim/);
        assert.doesNotMatch(c.claims, /b-mol2/);
      },
      '',
      '',
      '',
      'b-epic-x'
    )
  );

  it(
    'falls back to unscoped when issue_prefix is not set',
    withFakeBd(
      [
        {
          id: 'other-x',
          title: 'foreign task',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      async c => {
        await runNextCommand(['--json']);
        const r = JSON.parse(c.lines.join('\n'));
        assert.equal(r.bead.id, 'other-x'); // no prefix → fail open
      }
    )
  );

  it(
    'a failed prefix lookup fails closed — unscoped claiming must stop',
    withFakeBd(MIXED, async () => {
      process.env.FAKE_BD_CONFIG_FAIL = '1';
      assert.throws(() => projectPrefix(), /refusing to schedule/);
    })
  );
});

describe('bro next plans', () => {
  const plan = (over: Partial<Parameters<typeof applyNextPlan>[0]> = {}) => ({
    limit: 1,
    order: 'priority' as const,
    claim: true,
    gates: 'forbid' as const,
    scope: 'project' as const,
    json: true,
    filters: {},
    ...over,
  });

  const RICH = [
    ...MIXED,
    {
      id: 'b-low',
      title: 'low task',
      status: 'open',
      priority: 4,
      issue_type: 'task',
      created_at: '2026-01-04T00:00:00Z',
    },
    {
      id: 'b-bug',
      title: 'a bug',
      status: 'open',
      priority: 1,
      issue_type: 'bug',
      created_at: '2026-01-05T00:00:00Z',
    },
  ];

  it(
    'limit > 1 claims that many beads, in order',
    withFakeBd(RICH, async c => {
      applyNextPlan(plan({ limit: 3 }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.deepEqual(
        r.beads.map((b: { id: string }) => b.id),
        ['b-bug', 'b-older', 'b-newer']
      );
      assert.match(c.claims, /b-bug --claim/);
      assert.match(c.claims, /b-newer --claim/);
    })
  );

  it(
    'claim = false selects without claiming',
    withFakeBd(RICH, async c => {
      applyNextPlan(plan({ claim: false, limit: 2 }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.deepEqual(
        r.beads.map((b: { id: string }) => b.id),
        ['b-bug', 'b-older']
      );
      assert.equal(c.claims, '');
    })
  );

  it(
    'filters narrow the queue: types, max_priority, match',
    withFakeBd(RICH, async c => {
      applyNextPlan(plan({ filters: { types: ['bug'] } }));
      let r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.bead.id, 'b-bug');

      c.lines.length = 0;
      applyNextPlan(plan({ filters: { maxPriority: 2 } }));
      r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.bead.id, 'b-bug');
      assert.equal(r.queue, 3); // b-low (P4) is filtered out

      c.lines.length = 0;
      applyNextPlan(plan({ filters: { match: /task/ } }));
      r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.bead.id, 'b-older'); // b-bug's title doesn't match
    })
  );

  it(
    'labels declare the claimable scope — any-of, unlabeled excluded',
    withFakeBd(
      [
        {
          id: 'b-debt',
          title: 'debt row',
          status: 'open',
          priority: 2,
          issue_type: 'task',
          created_at: '2026-01-02T00:00:00Z',
          labels: ['debt'],
        },
        {
          id: 'b-ui',
          title: 'ui thing',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-03T00:00:00Z',
          labels: ['ui'],
        },
        {
          id: 'b-bare',
          title: 'no labels',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      async c => {
        applyNextPlan(plan({ filters: { labels: ['debt'] } }));
        let r = JSON.parse(c.lines.join('\n'));
        assert.equal(r.bead.id, 'b-debt');
        assert.equal(r.queue, 1);
        assert.equal(r.filtered, 2); // ui + unlabeled are out of scope

        c.lines.length = 0;
        applyNextPlan(plan({ filters: { labels: ['debt', 'ui'] } }));
        r = JSON.parse(c.lines.join('\n'));
        assert.equal(r.queue, 2); // any-of — both labeled beads qualify
      }
    )
  );

  it(
    'order changes the pick',
    withFakeBd(RICH, async c => {
      applyNextPlan(plan({ order: 'newest', claim: false }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.bead.id, 'b-bug'); // newest claimable by created_at
    })
  );

  it(
    'priority order ranks unblocking leverage above age — and below priority',
    withFakeBd(LEVERAGE, async c => {
      applyNextPlan(plan({ limit: 4, claim: false }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.deepEqual(
        r.beads.map((b: { id: string }) => b.id),
        // b-leveraged (dc 3) beats the older b-old inside P2; an absent
        // dependent_count sorts in the same zero tier as an explicit 0
        // (b-old before b-zero on age alone); b-deep's dc 9 can never
        // outrank its P4 — priority still dominates
        ['b-leveraged', 'b-old', 'b-zero', 'b-deep']
      );
      // the pick's leverage rides the JSON result for agents to read
      assert.equal(r.bead.dependent_count, 3);
    })
  );

  it(
    'a malformed dependent_count reads as zero leverage, never NaN',
    withFakeBd(MALFORMED, async c => {
      applyNextPlan(plan({ limit: 3, claim: false }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.deepEqual(
        r.beads.map((b: { id: string }) => b.id),
        // the real count wins despite newest age; 'many' and 2.9 both
        // collapse to the zero tier and fall back to age between them
        ['b-real', 'b-str', 'b-frac']
      );
      // emitted rows stay schema-valid: a malformed count is dropped on
      // read, never serialized where a nonnegative integer was declared
      assert.equal(r.beads[1].dependent_count, undefined);
      assert.equal(r.beads[2].dependent_count, undefined);
      assert.equal(r.bead.dependent_count, 1);
    })
  );

  it(
    'gates = "allow" puts HUMAN GATE beads in the queue',
    withFakeBd(GATED, async c => {
      applyNextPlan(plan({ gates: 'allow' }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.state, 'task');
      assert.equal(r.bead.id, 'b-gate');
      assert.equal(r.gates.length, 0); // the claimed gate isn't double-reported
      assert.match(c.claims, /b-gate --claim/);
    })
  );

  it(
    'filters that exclude everything report gated, not idle',
    withFakeBd(RICH, async c => {
      applyNextPlan(plan({ filters: { types: ['feature'] } }));
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.state, 'gated'); // not idle — claimable beads remain
      assert.equal(r.filtered, 4);
      assert.equal(r.queue, 0);
    })
  );

  it(
    'a failed claim that is not a race surfaces the error',
    withFakeBd(
      MIXED,
      async () => {
        // update fails on b-older but show still reports it open —
        // a bd outage, not a claim race: the error must propagate
        assert.throws(() => applyNextPlan(plan()));
      },
      '',
      'b-older'
    )
  );

  it(
    'a raced-away claim still fills the batch from the rest of the queue',
    withFakeBd(
      MIXED,
      async c => {
        applyNextPlan(plan({ limit: 2 }));
        const r = JSON.parse(c.lines.join('\n'));
        assert.deepEqual(
          r.beads.map((b: { id: string }) => b.id),
          ['b-newer']
        );
        assert.equal(r.queue, 2);
      },
      'b-older'
    )
  );

  it(
    'the schema routes through parseNextPlan — a parsed doc executes',
    withFakeBd(RICH, async c => {
      const p = parseNextPlan({ kind: 'next', limit: 1, json: true, filters: { types: ['bug'] } });
      applyNextPlan(p);
      const r = JSON.parse(c.lines.join('\n'));
      assert.equal(r.bead.id, 'b-bug');
    })
  );

  it(
    'scope = "all" opts out of the issue_prefix restriction',
    withFakeBd(
      [
        {
          id: 'other-x',
          title: 'foreign task',
          status: 'open',
          priority: 1,
          issue_type: 'task',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
      async c => {
        const p = parseNextPlan({ kind: 'next', scope: 'all', json: true });
        applyNextPlan(p);
        const r = JSON.parse(c.lines.join('\n'));
        assert.equal(r.bead.id, 'other-x');
        assert.equal(r.foreign, 0);
      },
      '',
      '',
      'b'
    )
  );

  it('scope rejects unknown values', () => {
    assert.throws(() => parseNextPlan({ kind: 'next', scope: 'universe' }), /scope.*project\|all/);
  });
});
