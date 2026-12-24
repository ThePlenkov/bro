# 07 — Product story: “Every agent needs a bro”

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4` (`/tmp/bro-audit`).  
Inputs read first: [`01-inventory.md`](./01-inventory.md), [`02-architecture.md`](./02-architecture.md), and [`03-ecosystem.md`](./03-ecosystem.md).

Epistemic key, used deliberately throughout:

- **[Verified As-Is]** — behavior read directly from source at the audit commit. This remains static verification unless a command/test is explicitly reported as run.
- **[Owner intent]** — README/spec/skill framing or aspiration. It is not treated as proof of runtime behavior or user value.
- **[Target]** — this audit's product/documentation proposal.
- **[Experiment]** — plausible but unproven capability; not part of the dependable product story.

Read-only validation performed for this section: `node --test scripts/site-agent-terminal.test.ts` passed 254/254 tests. The audit shell used Node `v24.22.0` because `/tmp/node-v26.0-linux-x64/bin` was absent at validation time; this test does not prove the CLI under its declared `>=26.4` engine. No source file was modified and no git commit/push was made.

---

## 1. Executive answer

**[Target] Concise positioning**

> **bro is the agent's bookkeeping sidekick: a local CLI plus lifecycle hooks that keep tasks, review threads, debt, goals, and proof visible after the model forgets. It puts deterministic state in front of the agent and uses bounded, mode-scoped gates; it is not a mandatory supervisor, not a model gateway, and not a substitute for a better model.**

Shorter landing-page version:

> **Your agent's sidekick for “done”. bro keeps the receipts: PR gate, review debt, session goal, and post-merge proof.**

This is narrower than the current owner headline. `README.md:8` says “Skills are instructions — bro is the brain,” and `README.md:68-74` says “Not a plugin — a system.” Those are **[Owner intent]** marketing statements. The verified implementation does not support a claim of central intelligence. It does support a claim of **portable deterministic lifecycle bookkeeping**.

The product center should be:

1. `bro act` — machine-readable PR/review state, unresolved threads, merge precondition.
2. `bro debt` — unresolved review findings survive the merge as a local ledger.
3. the lifecycle hook plane — host events rehydrate, nudge, veto narrow repeated loops, and apply bounded stop gates. `bro hooks` is the internal dispatch implementation, not a user-facing first workflow.
4. `bro goal` — a session goal survives compaction and produces stop-time reminders/optional judged verdicts.
5. `bro ship <PR>` — optional proof that the landed commit's required checks are green; unknown is not success.

Everything larger — especially `loop`, fleet/serve UI, convoy, mesh, and routing — should be presented as optional power or experiment, not as the price of admission. This agrees with the ecosystem audit's wedge analysis (`03-ecosystem.md:17-27`) and with the owner's own wedge sentence (`README.md:12-14`), but not with the current broad package/site emphasis.

**Non-negotiable honesty boundary:** bro must not claim lower cost, higher reliability, or premium-model equivalence. The arena ledger currently writes `null` for token counts, tool calls, act rounds, context peak, duplicate work, and cost (`packages/cli/src/benchmark/arena.ts:108-123`), and the benchmark README says bare paired execution still refuses to fabricate measurements because the external harness is incomplete (`dogfood/benchmark/README.md:18-36`).

---

## 2. What “companion, not supervisor” truthfully means

### 2.1 Verified companion properties

**[Verified As-Is]**

- **A session can remain passive.** `bro mode` defines `observe` as passive: ledger/spool recording and inbox delivery continue, but there is no rehydration, no gates, and no active probes (`packages/cli/src/commands/mode.ts:1-23`). A missing mode file resolves through `modes.default` and then `observe` (`packages/cli/src/commands/mode.ts:18-23`). This is the strongest evidence that bro is not inherently a boss process.
- **Host hooks are fail-open infrastructure.** `hooks/run.sh` says nothing may stall or fail the session and the script always exits 0 (`hooks/run.sh:5-7`). It has an 8-second default watchdog (`hooks/run.sh:69-73`) and no network fallback on the hook path (`hooks/run.sh:1-3`). Root `hooks.json` wires session start, post-compaction, prompt submit, post-tool, stop, and permission events (`hooks.json:1-74`).
- **Rehydration is context injection, not central control.** Session-start/post-compaction dispatch calls `emitSessionContext`, which emits `bro state — resume from here:` when state exists (`packages/cli/src/commands/hooks.ts:2436-2453`, `3176-3243`). Cloud agents that do not fire session-start get first-prompt rehydration once (`packages/cli/src/commands/hooks.ts:2455-2489`).
- **Stop enforcement is bounded and session-armed.** Connectors contribute `block`, `armedHint`, or `passive`; blocks fire only when the session armed that aspect. The first block is emitted once per session/aspect and later repetitions demote to hints (`packages/cli/src/commands/hooks.ts:2729-2868`). This is “gates, not loops,” not continuous supervision.
- **Delegation is peer-shaped.** `bro fleet delegate` is explicitly “agent A activates agent B”: `--wait` is one bounded synchronous provider turn; `--detach` uses the same registry spawn as `bro agents run`; the caller's `BRO_AGENT_ID` becomes `delegatedBy` provenance (`packages/cli/src/commands/delegate.ts:1-13`, `146-150`, `208-243`, `272-277`).
- **Facades are capability contracts, not a mandatory central backend.** `FacadeMap` names tasks, reviews, merge queues, specs, judge, events, queries, stacks, ledger, and claims as optional connector-provided capabilities (`packages/core/src/connectors.ts:1-23`, `83-117`). Commands ask for facades, not vendor connectors.

### 2.2 Verified supervisor-shaped parts that must not be hidden

**[Verified As-Is]** bro also contains supervisory runtimes. `bro loop` claims ready beads, creates worktrees, spawns configured agents, polls act gates, respawns fix/rebase rounds, merges, closes beads, and repeats (`packages/cli/src/commands/loop.ts:1-13`; implementation in `packages/rig/src/policies/loop.ts:2072-2280`). `bro daemon`, `bro drive`, `bro watch`, `bro serve`, convoy, and pipeline are additional control planes inventoried in `01-inventory.md:75-95`.

These do not make the companion story false, but they make it conditional:

- If `loop`/daemon/fleet are required for the first useful outcome, bro is a supervisor product.
- If the first useful outcome is `act`/`debt`/hooks in one ordinary agent session, bro is a companion product with optional automation.

**[Target]** Say the second, and package/document it that way. Do not pretend the supervisor-shaped code does not exist; label it “optional orchestration.”

### 2.3 Owner intent that should be rewritten

**[Owner intent]** The mission frame is “Every agent needs a bro”: agents coordinate peers and delegate recursively. The ecosystem audit repeats this as owner intent, not proof (`03-ecosystem.md:170-179`).

Recommended rewrite of the current brain/system language:

- Replace “bro is the brain” with **“bro keeps the books.”**
- Replace “Not a plugin — a system” with **“A small control plane your agent can carry.”**
- Replace “bro doesn't fix your code. bro makes sure it gets fixed.” with **“bro doesn't fix your code. It makes ‘fixed’ verifiable.”** The current sentence overpromises outcomes that depend on the agent, host, CI, and reviewers.

---

## 3. Pain narrative grounded in verified mechanisms

The pains below are real product pains in the repo's own documentation/specs, but the frequency and size of those pains are **[Owner intent]** unless explicitly measured. What this audit verifies is that bro has concrete mechanisms aimed at them.

**[Target] The one-minute product narrative, constrained to verified mechanics:**

> An agent claims work and opens a PR. Reviewers — human or bot — leave threads. The agent feels finished, but `bro act status` still reads the PR as blocked. Because the session touched the PR, the lifecycle hook can surface that gate at stop time; a session goal keeps asking for evidence without hard-blocking by itself. The agent fixes, rejects, or durably defers each thread, then merges through `bro act merge`, which re-evaluates the gate rather than trusting memory. If anything slipped through anyway, `bro debt collect` turns merged leftovers into a local ledger. If the landing matters enough to prove, `bro ship <PR>` records whether the merged commit is `proven`, `red`, or `unverifiable`. When the user says “you did this again,” `bro wtf` captures the complaint verbatim and `bro learn` can inject the resulting rule only when its trigger matches. bro is the companion holding the receipts; it is not the agent's manager.

Every clause above maps to source-verified behavior in the subsections below. The claims that are **not** licensed by that story are lower cost, higher model quality, universal host support, or guaranteed prevention.

### 3.1 “The review-thread treadmill never ends”

**Pain.** Review bots and humans leave threads. The agent fixes some, forgets others, merges, and the unresolved findings evaporate. README states this pain at `README.md:53-64`; that statement is owner framing, not a measured prevalence study.

**Verified mechanism:**

- `bro act status [PR]` fetches PR state and evaluates an exit gate. JSON or human output is printed before a blocked gate exits nonzero (`packages/cli/src/commands/act.ts:72-113`).
- The gate counts open threads, pending/failing checks, missing required checks, pending AI reviewers, SAST, reopened threads, conflicts, behind-base state, draft state, standing `CHANGES_REQUESTED`, and optional trusted-human approval (`packages/act/src/exit-gate.ts:82-180`).
- `bro act threads [PR]` prints unresolved threads as TSV: thread id, author, path/line, body prefix (`packages/cli/src/commands/act.ts:115-153`).
- `bro act merge` re-fetches state inside a merge slot, evaluates the gate, refuses a blocked merge, and pins the merge to the gate-evaluated head SHA (`packages/cli/src/commands/act-land.ts:220-331`; SHA pinning in `packages/cli/src/commands/act-land.ts:155-163`).
- After merge, `bro debt collect` collects unresolved threads. Threads already resolved in the host become `kind:'note'` audit rows, while unresolved findings become open debt records (`packages/debt/src/collect.ts:91-121`). The ledger is machine-local `.agents/review-debt/` and is locally excluded from git when inside a worktree (`packages/debt/src/store.ts:1-4`, `28-33`).

**Product sentence [Target]:** “The agent does not get to declare the review over because the conversation feels finished. `bro act` reads the PR; `bro debt` remembers what merged anyway.”

### 3.2 “The agent says done too early”

**Verified mechanism:**

- `bro goal <condition>` stores a session-scoped goal in `<git-common>/bro/hooks/goal/<session>.json`; session ids come from flags/env, and a bare-shell `_default` seed can materialize into the next session (`packages/cli/src/commands/goal.ts:13-27`, `62-95`, `164-190`).
- On every stop, an active goal emits context. Without a judge it is the plain reminder: verify before reporting done. With a configured judge, `met` clears the goal, `impossible` clears it, `not_met` spends a turn budget; failures degrade to the plain reminder (`packages/cli/src/commands/goal.ts:223-359`). Goal output is explicitly context, never `decision: block` (`packages/cli/src/commands/goal.ts:25-27`, `223-227`).
- Independently, running `gh pr ...`, `git push`, or `bro act ...` arms the `act` aspect through post-tool command classification (`packages/cli/src/commands/hook-command-classifiers.ts:186-208`, `270-284`). If the current PR gate is blocked, the act connector contributes a stop-gate block naming the blockers and the thread policy (`packages/act/src/connector.ts:230-275`); the hooks layer emits at most one hard block per aspect before demoting repeats to hints (`packages/cli/src/commands/hooks.ts:2831-2868`).

**Product sentence [Target]:** “A goal is a persistent receipt request. It does not trap the agent in a loop; it keeps asking for evidence until the condition is met, impossible, paused, or cleared.”

### 3.3 “Compaction and restarts lose the plot”

**Verified mechanism:**

- Session-start/post-compaction emits `bro state — resume from here:` with collected session context (`packages/cli/src/commands/hooks.ts:2436-2453`).
- Goal state survives because it is a file under the shared git-common hooks state, and `goalContextLines` restores active/paused status at session start/post-compaction (`packages/cli/src/commands/goal.ts:361-369`).
- `bro fleet resume` is the post-restart recovery pass. Durable intent can restore dead watches and armed supervisors; interrupted sessions are reported with resume argv but never auto-spawned (`packages/cli/src/commands/resume.ts:1-22`, `179-245`).

**Boundary:** This is state rehydration, not memory perfection. It depends on what connectors can reconstruct and what state was actually persisted.

### 3.4 “Zombie loops and dead-process residue burn attention”

Two distinct pains are verified and should not be conflated:

1. **Agent dead loops.** The dead-loop gate journals tool calls, detects four consecutive identical signatures, warns on post-tool, and vetoes a fresh repeated signature on pre-tool for 15 minutes. Different calls pass; observe mode never arms/vetoes (`packages/cli/src/commands/deadloop.ts:1-26`, `43-53`, `254-351`).
2. **Worktree/process litter.** `bro work prune --loop` reaps provably done loop/stack/worktree litter, releases claims whose worker is dead, re-registers ghost sibling dirs, caps parked resume caches, and supports `--dry-run` (`packages/cli/src/commands/work.ts:16-23`). A separate sweep kills stale nx daemons only when every rooted process in the tree is daemon-shaped; one non-daemon process keeps hands off (`packages/cli/src/commands/work-litter-nx.ts:63-89`, `111-130`).

**Owner-stated cost evidence, not a general measurement:** specs report concrete waste episodes — for example a watchdog pattern measured at 130 invocations against 712 requests, estimated at 18–40% of budget, motivating zero-inference polling (`specs/BRO-17-core.spec.md:12168-12182`), and a Stop hook burn of about 6.4 seconds plus probe timeouts (`specs/BRO-17-core.spec.md:45059-45062`). Treat these as anecdotes that shaped design, not product-level ROI proof.

### 3.5 “Delegation is copy-paste telephone”

**Verified mechanism:**

- `--wait` is one bounded synchronous ask on a configured ACP provider or API chat provider, with provider-wall refusal before spend and no registry entry (`packages/cli/src/commands/delegate-wait.ts:1-5`, `100-152`).
- Without a provider or routing chain, `--wait` fails loudly: `delegate --wait needs a provider — pass --provider <name> or declare fleet.routing.<class>.chain` (`packages/cli/src/commands/delegate-provider.ts:11-20`).
- `--detach` performs real work through `spawnStepAgent`, inheriting routing, walls, fleet caps, quotas, and claim artifacts, then returns the spawned `AgentInfo`; `delegatedBy` provenance is attached (`packages/cli/src/commands/delegate.ts:146-150`, `208-243`).
- Provider walls are re-read immediately before session creation so a wall landing after the first check still refuses before spend (`packages/cli/src/commands/delegate-provider.ts:71-107`; `packages/cli/src/commands/delegate-wait.ts:136-145`).

**Product sentence [Target]:** “Agents can ask other agents without copy-pasting state into a chat window. bro's job is provenance and admission control, not deciding who is the boss.”

### 3.6 “The same mistake recurs”

**Verified mechanism:**

- `bro wtf <complaint>` is an alias of `bro retrospect capture`; it stores the user's complaint verbatim as a `wtf` bead (`packages/cli/src/commands/retrospect.ts:1-12`, `64-78`).
- `bro retrospect record <plan.toml>` validates a retro plan, records a closed retro bead, and opens prevention beads routed by sink (`packages/cli/src/commands/retrospect.ts:108-128`). `bro retrospect status` exits 1 while any wtf remains unanswered (`packages/cli/src/commands/retrospect.ts:130-148`).
- `bro learn add` stores one imperative lesson with evidence and a declarative trigger (`packages/cli/src/commands/learn.ts:1-15`, `212-257`). Evidence kinds are `bead`, `pr`, `session`, `command`, or `text`; hook events are `session-start`, `prompt-submit`, and `post-tool` (`packages/learn/src/lesson.ts:15-31`).
- The learn connector injects matched lessons on session start, prompt submit, or post-tool, capped by a per-session fire budget (`packages/learn/src/connector.ts:1-21`).

**Boundary:** Stored lessons are not measured effectiveness. The ecosystem audit correctly says recurrence reduction needs evaluation (`03-ecosystem.md:221-225`, `270`).

### 3.7 “Cost per successful task is opaque”

**Verified As-Is:** most of bro's core mechanics are deterministic conventional code: act gate evaluation, debt collection, hook file state, worktree verdicts, delegation admission, and scheduling do not inherently require inference. Optional judge/router/agent calls are the inference-bearing edges.

**Also verified:** the paired measurement harness is incomplete. The current arena emits null for important cost/outcome fields (`packages/cli/src/benchmark/arena.ts:108-123`). Bare `run` refuses to fabricate measurements; accepted paired rows are externally measured and schema-validated (`dogfood/benchmark/README.md:18-36`).

**[Target] Honest cost story:** “bro moves repeated bookkeeping out of prompts and into deterministic code. That is a cost hypothesis worth measuring, not a proven savings claim.”

---

## 4. Verified command stories for the owner-flagged examples

| Command              | What source verifies                                                                                                                                                                                                                                                                                                                                                                                                                                 | Product role recommended                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `bro act`            | `status` evaluates the PR exit gate and exits nonzero when blocked after emitting the contract (`packages/cli/src/commands/act.ts:72-113`); `threads` emits unresolved TSV (`packages/cli/src/commands/act.ts:115-153`); `merge` refuses a blocked gate and re-fetches inside the merge slot (`packages/cli/src/commands/act-land.ts:220-331`).                                                                                                      | **Core wedge.** First command after “hello”.                                                                |
| `bro debt`           | `collect` scans merged PRs and refreshes the ledger unless dry-run/list-only (`packages/cli/src/commands/debt.ts:43-84`); unresolved threads become open debt rows, host-resolved threads become audit notes (`packages/debt/src/collect.ts:91-121`).                                                                                                                                                                                                | **Core wedge.** “Merged is not done.”                                                                       |
| `bro goal`           | Session-scoped persistent condition; stop hook emits context; judge optional and fail-open; turn budget supported (`packages/cli/src/commands/goal.ts:223-359`).                                                                                                                                                                                                                                                                                     | **Companion primitive.** Good first-class docs citizen.                                                     |
| `bro ship <PR>`      | Composes the act-gated merge cycle with post-merge evidence; proof bundle at `<git-common>/bro/ship/<run>/evidence.json`. In a normal run `proven` is the success exit; `dry-run` also exits 0 as an explicit no-write simulation (`packages/cli/src/commands/ship.ts:71-97`, `715-728`). Evidence verdicts are `proven`, `red`, `unverifiable`; unknown/missing proof is never proven (`packages/pipeline/src/stages/evidence.ts:5-18`, `194-249`). | **Core-adjacent proof.** Document after act merge; do not sell the full intent pipeline as the simple path. |
| `bro wtf`            | Alias for `retrospect capture`; stores verbatim complaint as bead; retro record creates prevention beads; status gates unanswered wtfs (`packages/cli/src/commands/retrospect.ts:1-12`, `64-78`, `108-148`).                                                                                                                                                                                                                                         | **Reflection primitive.** Useful, but effectiveness unmeasured.                                             |
| `bro loop`           | Autonomous backlog runner: claim, worktree, spawn, act-gate service, fix/rebase rounds, merge/close/repeat (`packages/cli/src/commands/loop.ts:1-13`; `packages/rig/src/policies/loop.ts:2072-2280`).                                                                                                                                                                                                                                                | **Optional orchestration.** Advanced guide, not quickstart.                                                 |
| `bro fleet delegate` | `--wait` bounded ask; `--detach` registry spawn; provenance and admission control (`packages/cli/src/commands/delegate.ts:1-13`, `146-150`).                                                                                                                                                                                                                                                                                                         | **Peer delegation.** Advanced but companion-native.                                                         |

---

## 5. [Target] Quickstart outline

Design rule: five minutes to one verified outcome. The first outcome is not “a fleet ran autonomously”; it is **a PR gate was read honestly and review debt survived the merge**.

### 0. Before you start

- Node `>=26.4` (`packages/cli/package.json:35-37`; inventory line `01-inventory.md:13`).
- Authenticated `gh`; `glab` for GitLab review facade where applicable (`site/content/docs/index.mdx:12-20`).
- `bd` unless the user deliberately chooses the jsonl store (`site/content/docs/index.mdx:19-20`).
- A git repo with a PR workflow.

Call out the current packaging mismatch: the CLI source package at the audit commit is version `0.3.4` and declares 36 internal `@broject/*` dependencies (`packages/cli/package.json:2-3`, `93-134`). Those internal packages are bundled into `dist` and stripped from published runtime metadata (`scripts/pack-cli.ts:1-10`), so the mismatch is a broad bundled feature/payload surface rather than a proven 36-package npm install. **[Target]** publish a narrow wedge install; until then do not claim the install is narrow.

### 1. Install and inspect

```bash
npx -y @broject/bro --help
# or, for a persistent install:
npm i -g @broject/bro
bro doctor
```

README and site docs say npm `latest` is `0.3.0` (`README.md:89-92`; `site/content/docs/index.mdx:29-32`), while the audited source package metadata says `0.3.4` (`packages/cli/package.json:2-3`). Critic verification on 2026-12-13 (`npm view @broject/bro version time --json`) found npm `latest`/`0.3.4` was already published on 2026-12-08; because the audit commit is dated 2026-12-12, the correct reading is stale README/site text plus additional unreleased source changes, not merely an unreleased `0.3.4`.

### 2. Wire only what the user wants

```bash
bro setup                 # local config layer
bro setup --beads         # optional stealth bd init
bro setup --skills        # optional thin agent skills
```

Explain exactly what setup writes: machine-local `bro.config.local.json`, excluded through `.git/info/exclude`; optional `bd init --stealth`; optional `.agents/skills/` wrappers (`packages/cli/src/commands/setup.ts:3-14`).

### 3. Optional: set the session contract

```bash
bro mode code        # active companion behavior for this session
bro goal "PR <N> has exit_gate=OK and is merged" --turns 5
```

Boundary callout: `bro goal` reminds/injects context; it does not hard-block by itself. A judge is optional and failure degrades to reminders.

### 4. Pick or skip task claiming

```bash
bro next
BEAD=<bead-id>
git switch -c "work/$BEAD"
```

Explain that `bro next` claims a ready bead and emits a work order; it does not cut the branch (`packages/cli/src/commands/next.ts:1-18`; existing quickstart correctly says this at `README.md:26-30`). Users with an existing PR can skip this step.

### 5. Open or select a PR

Use normal git/host commands. Do not teach bro as a replacement for `git` or `gh`:

```bash
git push -u origin HEAD
gh pr create --fill   # or glab mr create
PR=<number>
```

### 6. Drive the review gate

```bash
bro act status "$PR"
bro act threads "$PR"
# after fixing and pushing, a fix verdict is silent:
bro act resolve --thread <THREAD_ID>
# for reject/defer, either reply first and then resolve silently, or use the
# one-command form below (do not duplicate the same reply through both):
bro act resolve --thread <THREAD_ID> --comment "deferred to <BEAD_ID>"
bro act status "$PR"
```

Explain exit semantics: blocked status exits nonzero after printing the state; JSON consumers still receive structured blockers (`packages/cli/src/commands/act.ts:94-113`). Explain verdict semantics too: the act skill treats a silent resolve after a pushed fix as the fix verdict and reserves comments for reject/defer rationale (`skills/act/SKILL.md:92-104`). A defer additionally requires a durable bead/external reference; if that capture fails, the finding is not resolved as deferred.

### 7. Merge only through the gate

```bash
bro act merge "$PR"
# or, when this PR closes a claimed bead:
bro act merge "$PR" --bead "$BEAD"
```

Explain what the user bought: the merge path re-fetched state, re-evaluated the gate, pinned the expected head, and refused when blocked. `--bead` is the bead-closeout binding, not a prerequisite for users who skipped `bro next`. A manual `gh pr merge` can bypass this; bro cannot govern commands it did not run (`packages/cli/src/commands/act-land.ts:220-224`).

### 8. Sweep merged leftovers

```bash
bro debt prs
bro debt collect
bro debt status
bro debt next
```

Explain the ledger as machine-local evidence, not a team source of truth by itself.

### 9. Optional: prove the landing

```bash
bro ship "$PR"
bro ship status
```

Boundary: `ship` is useful when the user needs proof after merge. Unknown/unverifiable evidence is not success. The PR fast path always enters at `merge`; `--from` is refused for PR targets (`packages/cli/src/commands/ship.ts:151-182`), but the composed `bro merge` cycle is re-entrant and treats an already-merged PR as a no-op landing (`packages/cli/src/commands/merge.ts:1-9`, `588-620`). Therefore using `act merge` first is redundant but valid; users who want bro to perform the merge can call `ship` without the separate `act merge` step. Do not present the multi-stage `ship.pipeline.toml` interview/spec/fanout flow as part of the five-minute path; that formula exists (`formulas/ship.pipeline.toml:1-8`, `11-47`) but is a larger workflow.

### 10. Optional: automate

Only after the user trusts the manual loop:

```bash
bro loop --dry-run --agent '<agent command with {promptFile}>'
bro fleet delegate --provider <name> --wait 'review this diff'
```

Maturity warning: `loop` spawns agents and supervises PRs. It is not required for the wedge and is not proof of cost savings.

---

## 6. [Target] Task-oriented guide structure

Use task pages, not a flat command dump. Each page should answer: pain → when not to use → prerequisites → exact command → exit contract → state written → failure modes → proof of success → next task.

Proposed tree:

1. **Start here**
   - Install and run `bro doctor`
   - Choose active vs observe mode
   - Understand flat vs grouped spellings
2. **Close one PR honestly**
   - Read the gate with `bro act status`
   - Work unresolved threads with `bro act threads`
   - Resolve/reply/defer threads
   - Merge with `bro act merge`
3. **Keep merged findings visible**
   - Collect debt after merge
   - Triage one item with `bro debt next`
   - Sync/export debt into the task store
4. **Carry a completion condition across turns**
   - Set/pause/resume/clear `bro goal`
   - Understand goal reminders vs hard stop gates
   - Configure or disable the optional judge
5. **Prove a landing**
   - Use `bro ship <PR>` for the fast path
   - Read `bro ship status` and `evidence.json`
   - Handle `red` and `unverifiable` without treating them as green
6. **Recover after compaction or restart**
   - Read session rehydration
   - Run `bro fleet resume --dry-run` then resume
   - Inspect interrupted sessions without auto-spawning them
7. **Clean up agent litter safely**
   - Inspect with `bro work list`
   - Dry-run `bro work prune --loop --dry-run`
   - Understand why nx daemons are signaled only when they are the sole rooted occupants
8. **Ask or activate another agent**
   - Configure a provider first
   - Use `delegate --wait` for a bounded question
   - Use `delegate --detach` for real work
   - Read `delegatedBy` provenance and provider-wall refusals
9. **Capture a mistake and prevent recurrence**
   - Capture verbatim with `bro wtf`
   - Write/record a retro plan
   - Add trigger-gated lessons with evidence
   - Measure recurrence before claiming improvement
10. **Automate the backlog — advanced**
    - Dry-run `bro loop`
    - Configure the agent/provider lane
    - Understand fix rounds, parks, merge timeout, and worktree retention
    - Operate/watch/stop the loop
11. **Extend bro**
    - Choose plugin vs connector vs host adapter vs agent connector
    - Follow the plugin-author reference in section 8

Spelling recommendation: source currently mounts both flat plugin names and grouped namespaces (`packages/cli/src/index.ts:36-49`); there is no active `flatDeprecated` entries in the registry. **[Target]** Use flat wedge spellings (`bro act`, `bro debt`, `bro goal`) in the quickstart because they match the registry names, skills, and current README. Use grouped spellings (`bro review act`, `bro flow loop`) as an organizational map in reference docs. Do not call either form deprecated unless code actually marks it.

---

## 7. [Target] Conceptual reference skeleton

1. **The companion contract**
   - session-local state vs shared git-common state
   - `observe` vs active modes
   - context injection vs hard block
   - gates-not-loops and once-per-aspect stop blocks
2. **What “done” means**
   - agent belief vs evidence
   - act exit gate fields and blockers
   - merged vs proven
   - unresolved threads vs post-merge debt
3. **Lifecycle hooks**
   - host event model in `hooks.json`
   - fail-open shell boundary and watchdog
   - session-start/post-compaction rehydration
   - prompt/post-tool context
   - pre-tool vetoes, including dead-loop gate
   - stop-gate arming model
4. **State planes**
   - machine-local debt ledger `.agents/review-debt/`
   - shared `<git-common>/bro/` hook/goal/agent/pipeline/ship state
   - machine-local XDG session ledger/leases/walls
   - external systems of record: review host, task store, merge queue
   - ownership and failure visibility for each plane
5. **Facades and connectors**
   - command asks for `tasks`, `reviews`, `judge`, etc., never a vendor
   - optional capability presence
   - auth remediation owned by connector
   - lifecycle hook probes fail open
6. **Plans and formulas**
   - versioned TOML plans routed by `kind`
   - `BroPlugin.planSchema` + `runPlan` pair
   - pipeline formulas as the working baseline: `formulas/ship.pipeline.toml` and `formulas/contract.pipeline.toml` are real files interpreted by `@broject/pipeline` (`01-inventory.md:263-270`)
   - Beads workflow formulas are instructions/molecules, not self-enforcing magic (`01-inventory.md:263-270`)
7. **Delegation and orchestration**
   - peer delegation vs optional supervisors
   - `--wait` vs `--detach`
   - routing as lane selection/admission, not intelligence claims
   - fleet/loop/daemon as opt-in power tools
8. **Evidence and proof**
   - act gate evidence
   - ship evidence bundle
   - trace/provenance
   - unknown is never green
9. **Reflection and learning**
   - wtf/retro/prevention beads
   - lesson triggers and budgets
   - memory vs evaluated prevention
10. **Cost and measurement**
    - deterministic mechanics vs inference-bearing edges
    - benchmark schema and current nulls
    - required metrics before claims: cost, tokens, wall time, act rounds, human interventions, duplicate/abandoned work, merged findings without follow-up
11. **Maturity labels**
    - core: act, debt, hooks, mode, goal, ship fast path
    - optional power: loop, fleet, watch/drive/daemon, worktree cleanup, delegation
    - experimental: ACP proxy policy edge, mesh federation, model-driven routing
    - experimental does not mean broken; it means unmeasured or protocol/adoption-risky

Model-driven routing must stay in the experimental bucket. The owner spec itself says current routing pays a judge per task, has no outcome memory, and no measurement of whether it beats static or cheap routing (`specs/BRO-17-core.spec.md:2624-2641`). Formulas, not model-driven routing, are the owner-designated baseline; the audit verifies their implementation, not end-to-end operational effectiveness.

---

## 8. [Target] Plugin-author reference skeleton

Start with a seam chooser:

| I want to…                                 | Use this seam            | Verified contract                                           |
| ------------------------------------------ | ------------------------ | ----------------------------------------------------------- |
| add a `bro <name>` command                 | external `BroPlugin`     | `packages/core/src/plugin.ts:36-96`                         |
| bind a task/review/spec/judge/etc. backend | `Connector` + facade     | `packages/core/src/connectors.ts:1-23`, `83-117`, `202-230` |
| contribute lifecycle context/gates         | `Connector.hooks`        | `packages/core/src/connectors.ts:165-200`                   |
| add a host-client adapter                  | client adapter packaging | `site/content/docs/plugins.md:19-63`                        |
| add an agent execution backend             | agent connector          | outside this section's scope; point to architecture audit   |
| make a structured TOML workflow executable | `planSchema` + `runPlan` | `packages/core/src/plugin.ts:58-65`                         |

Recommended chapters:

1. **Mental model**
   - the CLI is a thin host (`packages/cli/src/index.ts:1-14`)
   - built-ins and externals share the registry
   - plugins are code; skills are policy; config is validated input; contracts are machine-readable output
2. **Minimal command plugin**
   - required `name`, `summary`, `run`
   - optional `argvPrefix`, `skill`, `configKey`, `docs`, `connectors`, `group`, `contract`
   - exact `definePlugin` example
3. **Loading and validation**
   - configure `plugins` in `bro.config.ts`
   - relative paths resolve inside repo and cannot escape it (`packages/cli/src/plugins.ts:1925-1948`)
   - invalid plugins warn and are skipped (`packages/cli/src/plugins.ts:1994-2032`)
   - built-in command name collisions rejected (`packages/cli/src/plugins.ts:1973-1976`)
   - config section collisions have the external schema removed (`packages/cli/src/plugins.ts:1977-1986`)
   - `configKey`/`configSchema` and `planSchema`/`runPlan` must arrive as pairs (`packages/cli/src/plugins.ts:1653-1671`)
4. **Command contract authoring**
   - declare flags/exits/json schema refs in `CliContract` (`packages/core/src/plugin.ts:13-34`)
   - absent means undocumented, not flagless (`packages/core/src/plugin.ts:90-92`)
   - stdout vs stderr discipline
   - exit code taxonomy and machine-readable output stability
5. **Config authoring**
   - normalization/defaults
   - global/project/local layering
   - never write secrets to argv or logs
   - validate invalid input loudly
6. **Connector authoring**
   - implement only capabilities truly present; absence is honest (`packages/core/src/connectors.ts:1-7`)
   - remote and directory matching precedence (`packages/core/src/connectors.ts:12-22`)
   - auth probe returns remediation string or null (`packages/core/src/connectors.ts:213-219`)
   - facade method semantics and error behavior
7. **Lifecycle hook authoring**
   - `sessionStart`, `parallelWork`, `promptSubmit`, `postTool`, `stopGate`, `preTool`, `taskFinish` (`packages/core/src/connectors.ts:170-200`)
   - all probes fail open
   - keep probes bounded and cheap; hook latency is user-visible
   - `GateContribution.block` vs `armedHint` vs `passive` (`packages/core/src/connectors.ts:121-133`)
   - `PreToolVerdict.block` vs input rewrite vs warn (`packages/core/src/connectors.ts:135-148`)
   - activeIn mode gating
8. **Plan authoring**
   - schema version, kind, validation, execution
   - idempotence and recovery expectations
9. **Skill authoring for a plugin**
   - skill is policy-only and points at CLI mechanics
   - no duplicated command tables that can rot
   - state exact prerequisites and failure behavior
10. **Testing a plugin**
    - contract validation tests
    - facade fake/in-memory tests
    - hook fixture tests per event
    - malformed config/input tests
    - latency budget test for hook probes
11. **Distribution and compatibility**
    - repo-local vs npm package specifier
    - TypeScript erasable-syntax limitation as documented in current plugin docs (`site/content/docs/plugins.md:96-112`)
    - versioning and breaking-change policy
12. **Security and safety**
    - no secrets in argv or error strings
    - relative plugin paths cannot escape the repo
    - destructive actions need evidence and fail-closed verdicts
    - hooks must not stall the host; connectors must cap output/work

---

## 9. [Target] Migration docs outline

No migration tooling was verified in this audit. This is a documentation proposal, not a claim that migrations are automated.

1. **From prompt-only agent bookkeeping to bro**
   - before: prompt says “remember threads / don't stop / sweep debt”
   - after: `act`, `goal`, hooks, `debt`
   - state map: prompt instruction → CLI state file/gate/ledger
   - rollback: `bro mode off`/`observe`, uninstall client adapter, remove hook wiring
2. **From an existing PR to the wedge workflow**
   - no need to adopt beads first if the immediate need is `act`
   - exact first commands
   - optional later adoption of `bd`/`bro next`
3. **Flat and grouped command spellings**
   - current compatibility statement: both dispatch (`packages/cli/src/index.ts:36-49`)
   - canonical documentation choice
   - mapping table: `bro act` ↔ `bro review act`, `bro loop` ↔ `bro flow loop`, `bro retrospect` ↔ `bro self retrospect`, etc.
   - clear warning that neither spelling should be called deprecated until registry metadata says so
4. **Config layer migration**
   - committed `bro.config.{ts,json}` policy vs gitignored local `bro.config.local.*` vs global XDG config
   - what `bro setup` writes and does not write
   - how to move machine-local secrets/preferences out of committed config
5. **Task-store migration**
   - default beads store vs jsonl fallback
   - what happens to existing beads, debt rows, claims, and labels
   - verify with `bro doctor` and read-only status commands before mutation
6. **Host plugin migration**
   - marketplace clients vs `bro clients install` clients (`site/content/docs/index.mdx:102-125`)
   - stale adapter detection and uninstall semantics
   - host-specific hook differences; do not promise identical enforcement
7. **Manual review workflow to act/debt**
   - preserve human ownership warnings
   - manual `gh pr merge` bypasses bro
   - debt labels and scan-once semantics
8. **Optional orchestration adoption**
   - manual act loop → watched PR → `drive`/`daemon` → `loop`
   - preflight dry-run and cleanup/rollback
   - when not to migrate: no provider, no bd, no CI discipline, no human approval policy
9. **Future narrow-kernel package migration** **[Target only]**
   - broad 0.x monolith to narrow core + optional extras
   - feature detection table: core/power/experimental
   - config/state compatibility guarantees
   - deprecation windows and exact removal notices
10. **Troubleshooting migrations**
    - hook does not fire
    - hook fails open silently
    - `bd` absent or wrong backend
    - `gh`/`glab` auth failure
    - stale worktree/agent/goal state
    - how to collect evidence before opening an issue

---

## 10. Existing site and interactive animation review

### 10.1 What the implementation actually does

**[Verified As-Is]**

- The home hero says “A toolkit for agent workflows,” then renders `CaseGallery` (`site/src/routes/index.tsx:59-83`). The scenario section positions the wedge as `task → agent → PR → gate → debt` and says no fleet/model gateway is required (`index.tsx:86-103`).
- `CaseGallery` is a sidebar of capability groups plus one shared animated terminal. It supports anchor deep links, keyboard tab navigation, roving tabindex, and a no-JS static transcript fallback (`site/src/components/CaseGallery.tsx:13-24`, `74-130`, `176-225`).
- `AgentTerminal` server-renders a finished transcript, respects reduced motion, holds the first frame after hydration instead of wiping it, loops cases, and exposes play/replay/fullscreen controls (`site/src/components/AgentTerminal.tsx:27-30`, `152-228`, `292-330`).
- Scene data has an explicit honesty model: `cmd`/`out` are classified as captured; `user`/`think`/`hook`/`agent` are dramatized framing (`site/src/scenes/model.ts:15-22`, `37-51`).
- The test suite checks every command/output line against capture files, output attachment to commands, 3–10 second case duration, at most three commands per case, capture coverage, and fabrication rejection (`scripts/site-agent-terminal.test.ts:29-135`, `162-168`, `267-330`). The read-only run passed 254/254 tests.
- The gallery currently gives comparable visual weight to review loop, reflection, orchestration, mesh, routing, debugging, planning, comms, and hooks (`site/src/scenes/index.ts:16-71`).

### 10.2 Product problems in the current animation

1. **It is broader than the wedge.** Orchestration, mesh, routing, comms, and hooks are equal first-view citizens even though ecosystem evidence says the defensible wedge is narrower (`03-ecosystem.md:17-27`, `319-331`). This teaches breadth before trust.
2. **The `merge` scene proves a merge commit exists, not that bro performed the merge.** It shows `bro act status 1587`, then `git log --oneline -1 origin/main` containing a `#1587` commit, then the dramatized agent says “OK — merged” (`site/src/scenes/behavior.ts:88-103`). That is evidence that the PR landed, but no `bro act merge` command appears, so the scene does not demonstrate the causal act-gated merge path it visually implies. The honesty test validates that lines came from captures, not which actor caused the merge.
3. **No goal scene and no ship proof scene.** Two of the clearest companion/proof primitives are absent while mesh/router scenes are present.
4. **The delegate scene is honest but negative.** It shows delegation refusing because no provider is configured (`site/src/scenes/orchestration.ts:14-33`). That is better than fabricating success, but if delegation is a hero feature the page needs a configured success capture or must keep it in an advanced section.
5. **Version/provenance can rot.** Behavior scenes cite `@broject/bro 0.3.0` captures (`site/src/scenes/behavior.ts:13-23`) while the audit package is `0.3.4`; orchestration scenes say “from main” without a commit (`site/src/scenes/orchestration.ts:3-12`). The audience cannot tell whether behavior still matches the release.
6. **Hook lines are dramatized but visually system-like.** The model is honest in code, but the caption only says prompts/thinking/replies are dramatized in some scene sources. Make the visual provenance explicit: captured command/output vs dramatized narration/hook annotation.

### 10.3 [Target] Recommended site changes

1. **Re-order the first gallery around the verified wedge:** act gate → threads → act merge → debt collect → debt next → goal stop reminder → ship evidence. Move orchestration/mesh/router into an “advanced / optional” section.
2. **Fix the merge scene.** Either capture and show `bro act merge 1587` or change the agent line to “OK — it is ready to merge,” not “merged.” Prefer the real merge command.
3. **Add a goal scene.** Use the no-judge fallback or clearly label a judged variant. Do not show the goal hard-blocking; source says it never emits `decision: block`.
4. **Add a ship fast-path scene.** Show `bro ship <PR>`, `bro ship status`, and an `unverifiable` case if possible. The strongest product lesson is “unknown is never green.”
5. **Recapture at a pinned release and print it.** Captions should say exact bro version/commit, bd version, host, date, and which lines are trimmed. “from main” is not enough.
6. **Label maturity in the sidebar.** Core / optional power / experiment. Router and mesh should not look as safe or central as act/debt.
7. **Align the animation with the existing scenario section.** The homepage already has a wedge scenario immediately after the hero (`site/src/routes/index.tsx:86-103`); make the hero animation prove those same copyable steps instead of presenting orchestration/mesh/router as an equally central product universe.
8. **Keep the accessibility work.** The no-JS fallback, reduced-motion behavior, transcript for screen readers, keyboard tabs, and no-wipe hydration are good and should be preserved.

---

## 11. Three lightly humorous YouTube scenarios

These are scripts/storyboards, not claims of recorded end-to-end runs. Commands are real; outputs should be captured live before publication. Do not invent benchmark results or premium-model comparisons.

### 11.1 “Done-ish is not done” — premature completion

**Length:** 60–90 seconds.  
**Verified mechanics used:** `bro goal`, post-tool act arming, stop gate, `bro act status`, `bro act threads`, `bro act merge`.

**Beat sheet:**

1. User types: “Ship PR 42. Don't tell me it is done until the gate is green.”
2. Agent runs:

   ```bash
   bro goal "PR 42 has exit_gate=OK and is merged" --turns 3
   bro act status 42
   ```

3. Terminal shows blockers. Agent suddenly develops selective eyesight: “Looks green-ish.”
4. Agent tries to stop. Because `bro act status` arms the act aspect (`packages/cli/src/commands/hook-command-classifiers.ts:205-208`), the stop hook can emit the act gate's block once when the current PR is blocked (`packages/act/src/connector.ts:230-275`; `packages/cli/src/commands/hooks.ts:2831-2868`). Separately, the goal emits its context reminder; it never hard-blocks (`packages/cli/src/commands/goal.ts:223-227`).
5. Cut to agent muttering: “Fine. Receipts.”

   ```bash
   bro act threads 42
   # fix / reply / resolve
   bro act status 42
   bro act merge 42 --bead <BEAD>
   ```

6. Punchline: **“bro is not impressed by confidence. bro wants the gate.”**

**Accuracy captions:**

- “Goal reminders are context, not a hard block.”
- “The act stop gate blocks at most once per aspect; repeated stops become hints.”
- “A manual merge outside bro bypasses bro.”

### 11.2 “Delegate like a bro, not a game of telephone” — cross-agent delegation

**Length:** 90 seconds.  
**Verified mechanics used:** `bro fleet delegate --wait`, `--detach`, provider validation, provider-wall admission, `delegatedBy` provenance.

**Beat sheet:**

1. Agent A is 90% sure about a retry diff, which is a statistically dangerous amount of sure.
2. A quick ask:

   ```bash
   bro fleet delegate --provider reviewer --wait --timeout 60 \
     "Review the relay retry diff. Name only concrete correctness risks."
   ```

   Caption: `--wait` is one bounded ACP turn or one API chat turn; no registry entry (`packages/cli/src/commands/delegate-wait.ts:1-5`).
3. Flash the honest failure if the demo repo lacks the provider:

   ```text
   delegate --wait needs a provider — pass --provider <name> or declare fleet.routing.<class>.chain
   ```

   This exact failure is source-verified (`packages/cli/src/commands/delegate-provider.ts:11-20`) and already honestly represented in the site capture scene (`site/src/scenes/orchestration.ts:24-33`).
4. Configure the provider, then detach real work:

   ```bash
   bro fleet delegate --provider fixer --detach \
     "Fix the failing relay retry test and open a PR. Do not merge."
   ```

5. The result printout includes an agent id; when the caller has `BRO_AGENT_ID`, `delegatedBy` provenance rides along (`packages/cli/src/commands/delegate-cli.ts:127-144`; `packages/cli/src/commands/delegate.ts:75-79`). Emphasize: agent A activated agent B; bro did not become their manager.
6. Punchline: **“Delegation with receipts. Because ‘my friend said it was fine’ is not a verification strategy.”**

**Accuracy captions:**

- “Detached spawns can be refused by routing, provider walls, fleet caps, and quotas.”
- “No claim is made that the delegated agent is correct or cheap.”

### 11.3 “The goldfish learns (once)” — recurring mistakes

**Length:** 90–120 seconds.  
**Verified mechanics used:** `bro wtf`, `bro retrospect schema/record/status`, `bro learn add`, trigger-gated lesson injection.

**Beat sheet:**

1. User: “You resolved the thread without fixing it AGAIN.”
2. Agent does not apologize first. It captures evidence verbatim:

   ```bash
   bro wtf 'you resolved the thread without fixing it again'
   ```

   The command treats the complaint as literal text and writes a wtf bead (`packages/cli/src/commands/retrospect.ts:64-78`).
3. Agent produces a retro plan rather than a vibes-based confession:

   ```bash
   bro self retrospect schema
   $EDITOR retro.toml
   bro self retrospect record retro.toml
   bro self retrospect status
   ```

   `record` creates prevention beads; `status` exits nonzero while a wtf is unanswered (`packages/cli/src/commands/retrospect.ts:108-148`).
4. Agent stores a mechanical reminder with evidence. Example assumes the retro/prevention bead id is `bro-abc`:

   ```bash
   bro learn add \
     --lesson 'Never resolve a review thread before the fix is pushed' \
     --on post-tool \
     --match-commands 'bro act resolve' \
     --budget 1 \
     --evidence bead:bro-abc
   ```

   Evidence kind `bead` and hook event `post-tool` are valid schema values (`packages/learn/src/lesson.ts:15-31`). The command requires at least one evidence item (`packages/cli/src/commands/learn.ts:212-257`).
5. Later, the agent reaches for `bro act resolve` too early. The learn connector can inject `bro learn <id>: Never resolve...` on post-tool, capped by the per-session budget (`packages/learn/src/connector.ts:1-21`).
6. Punchline: **“A goldfish with a ledger is still a goldfish — but now it has receipts.”**

**Accuracy captions:**

- “A stored lesson is not proof of prevention. Measure recurrence before claiming improvement.”
- “Prose rules that repeatedly fail should escalate to mechanical guardrails”; this is policy in the wtf skill (`skills/wtf/SKILL.md:56-65`), not an automatically proven outcome.

---

## 12. Documentation voice rules

**[Target]**

1. Use “verified,” “gate,” “ledger,” “proof,” “state,” and “refusal” more than “intelligent,” “brain,” “autonomous,” or “seamless.”
2. Every hero command needs an exit/artifact answer: what does stdout mean, what exit code matters, what file/state changed?
3. Every optional model call must be labeled optional. Never let judge/router language imply the deterministic wedge needs inference.
4. Never say bro prevents all premature completion. Say it can emit bounded context/gates when armed.
5. Never say bro orchestrates agents “for free.” Spawning agents costs whatever those agents cost; bro's own control-plane inference is mostly avoidable, but savings are unmeasured.
6. Never say unknown checks are green. `ship` explicitly treats unknown/unverifiable as non-proven.
7. Never show a successful delegation, merge, or benchmark unless the capture actually contains it.
8. Keep humor at the agent's expense, not the user's. bro is the sidekick with receipts, not a hall monitor.

---

## 13. Gaps this section did not close

- No end-to-end CLI runs of `act`, `debt`, `goal`, `ship`, `loop`, or `delegate` were performed because `node_modules` is absent in the audit checkout. Behavior here is static source verification, except the site test run explicitly reported above.
- The instructed Node path `/tmp/node-v26.0-linux-x64/bin` was absent, so even the site test ran under the ambient Node `v24.22.0`, below the CLI package's declared `>=26.4` engine.
- No measured user pain frequency, cost reduction, reliability lift, recurrence reduction, or premium-model equivalence exists in the audited evidence. Product copy must not invent it.
- The exact npm `latest` version/dist-tag was not queried; only the documentation claim versus package metadata mismatch is reported, without resolving whether it is stale documentation or an unreleased checkout.
- The host-by-host hook behavior matrix was not re-audited here. This document verifies the shared hook engine and root hook wiring, not every client adapter edge.
- Migration tooling is only proposed; no verified automated migration path was found in this section's source reading.
