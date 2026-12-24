# 06 — Arena: independent benchmark runner design

Audit target: `ThePlenkov/bro` at commit `fb6c320191f08a03f6e740e1a7e6b9f10cf312a4`; checkout `/tmp/bro-audit`.

## Epistemic status used in this document

- **[Verified As-Is]** — behavior directly read from source at the audit commit.
- **[Intent]** — owner/product statements. These are not treated as measured behavior.
- **[Target]** — recommended design proposed by this audit.
- **[Experimental]** — ideas that should remain behind measurement or feature flags.

## 1. Verdict

**[Target] Do not finish bro's in-process arena as the primary evaluator.** Reuse **Harbor** as the execution/evaluation substrate, Harbor's task format (the Terminal-Bench lineage) for isolated tasks, and ATIF trajectories for portable process metrics. Build only three small pieces:

1. a corpus-to-Harbor task-pack generator;
2. a thin `bro`-enabled agent adapter/configuration layered on the same coding-agent integration used for the bare arm;
3. an independent results normalizer/analyzer that reads Harbor trial artifacts and emits bro-compatible paired-result JSONL plus a standalone report.

This keeps the evaluator able to measure bro even when bro crashes, because neither task execution, verification, nor analysis invokes bro. Existing bro schemas may be reused as data contracts, but bro code must not be in the critical path.

The current implementation is not yet an evaluation harness in the required sense:

- `runArenaTrial` clones a revision and executes one shell command (`packages/cli/src/benchmark/arena.ts:68-70`, `136-158`), but outcome is merely `exitCode === 0` (`arena.ts:94-119`). There is no independent acceptance verifier.
- Most measurements are explicitly emitted as `null`: tokens, tool calls, act rounds, context peak, duplicate work, follow-up findings, and cost (`arena.ts:110-118`).
- The user-facing command refuses real paired execution: `bro self benchmark run` dies with “paired benchmark execution is not implemented” unless `--record` is used (`packages/cli/src/commands/dogfood.ts:1148-1178`). `--record` is only a validation/append seam for externally measured rows (`dogfood.ts:1076-1137`).
- The corpus discipline is good **[Verified As-Is]**: pinned revisions, repeated rows, pre-set targets, and “unknown is not 0” are documented in `dogfood/benchmark/README.md:6-35`; the corpus currently contains 11 tasks. But the execution path that would enforce fair conditions does not exist.

**[Intent]** The README positions bro as the “agent's sidekick” (`README.md:8`) and the wedge as deterministic lifecycle closure (`task → agent → PR → gate → debt`) with no fleet or model gateway required (`README.md:12-14`). Therefore the arena should measure bro as an optional companion layer on an otherwise unchanged agent, not as a replacement agent or mandatory supervisor. The reliability/cost hypothesis remains unmeasured by the verified implementation.

## 2. Verified As-Is evidence and audit-critical defects

### 2.1 What is already useful

| Component            | Verified behavior                                                                                                                                                                                                                                             | Reuse decision                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Run-ledger schema    | `runLedgerSchema` captures identity, pinning, variant, repeat, timing, token/cost/process metrics, outcome, commands, interventions, and identities (`packages/cli/src/benchmark/run-ledger.ts:8-72`). Nullable metrics are explicit (`run-ledger.ts:22-40`). | **Reuse as an export contract**, not as executable infrastructure.        |
| Evidence collector   | Evidence joins only by matching `runId`; mismatches throw (`packages/cli/src/benchmark/collector.ts:80-84`, `153-171`). Unknown/non-integer measurements remain `null` rather than being coerced to zero (`collector.ts:69-79`, `108-119`).                   | **Reuse the rule**. Implement independently in the analyzer.              |
| Paired-row admission | `toPairedResult` refuses incomplete rows and names unknown metrics (`collector.ts:173-203`). The CLI also validates row shape before appending (`dogfood.ts:989-1074`).                                                                                       | **Reuse semantics**, but do not require bro to validate benchmark output. |
| Report caution       | Existing aggregation marks fewer than three repeats as a pilot and reports no significance claims (`packages/cli/src/benchmark/report.ts:115-128`). Tests explicitly encode this behavior (`packages/cli/src/benchmark/benchmark.test.ts:240-256`).           | **Reuse caution**; extend reporting to success/cost.                      |
| Corpus discipline    | Every row must name a corpus task at its pinned revision (`dogfood/benchmark/README.md:18-32`); history tasks are supposed to be closed beads plus merged PRs (`README.md:10-14`).                                                                            | **Reuse corpus metadata**, but sanitize prompts and snapshots before use. |

The benchmark unit tests are also pointed in the right direction: the fixture proves pinned checkout and environment propagation (`benchmark.test.ts:69-103`), unknown metrics are rejected (`benchmark.test.ts:117-119`), evidence identity mismatches throw (`benchmark.test.ts:121-126`), and malformed JSONL reports line numbers (`benchmark.test.ts:280-286`). These are good conformance cases for the independent runner.

### 2.2 Blocking defects in the current arena concept

1. **Outcome is not measured independently.** `passed` is derived directly from the agent command's process exit status (`arena.ts:94`, `arena.ts:119`). Coding agents commonly exit zero after incomplete work. A benchmark must evaluate the final workspace with tests the agent cannot alter or inspect in advance.

2. **Future-history leakage is built into the checkout primitive.** `checkout()` performs a full `git clone --no-checkout` and then checks out the pinned revision (`arena.ts:68-70`). For history tasks whose `revision` is the parent of a merged fix, the clone can still contain future refs/objects. An agent can inspect `git log --all`, remote refs, or objects and copy the answer. The snapshot must be exported with `git archive` (or equivalent) and re-initialized as a fresh single-commit repository.

3. **The corpus text leaks oracle locations if used verbatim.** Example: `bro-rw8z3` says the reference is PR #1080 in the description and its success criterion says behavior lands “per the reference PR #1080 diff” (`dogfood/benchmark/corpus.json:42-46`). Other entries repeat the same pattern, e.g. `bro-9ti7h` at `corpus.json:73-77`. If the agent receives that text and network access, it can retrieve the public PR diff even with no local git history. Execution is unimplemented, so this is not yet verified runner behavior; it is a corpus-use hazard that the target design must remove.

4. **The paired-results schema is broader than the runner can measure.** The CLI requires non-null integers for most process metrics in externally recorded rows (`dogfood.ts:960-1057`), while the arena currently produces `null` for those same metrics (`arena.ts:110-118`). `toPairedResult` therefore correctly rejects raw arena output (`collector.ts:193-203`). This is safer than fabrication, but it means the current pipeline cannot produce accepted rows end-to-end.

5. **No matched-constraint scheduler exists.** `ArenaTrial` has fields for model, variant, repeat, timeout, and environment (`arena.ts:8-22`), but there is no implementation that pairs arms, randomizes/interleaves repeats, pins container images, equalizes network/resource access, or records tool/agent versions.

6. **No blinding or independent qualitative assessment exists.** There is no blinding mechanism for review quality, process artifacts, or subjective failure classification.

## 3. Existing evaluation tools: research before building

I read the parallel ecosystem audit where available and independently checked upstream project documentation. The tool choice should be conservative:

| Tool                                    | Verified upstream capability                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Fit for this job                                                                                                                                                                                                   | Decision                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Harbor**                              | “Framework for evaluating and optimizing agents”; evaluates arbitrary agents including Claude Code, OpenHands, Codex CLI; runs benchmarks locally in Docker or in parallel through providers; official harness for Terminal-Bench 2.0. Sources: <https://raw.githubusercontent.com/harbor-framework/harbor/main/README.md>, <https://github.com/harbor-framework/harbor>.                                                                                                      | Direct fit: container isolation, agent integrations, repeated jobs, verifier rewards, trajectories, artifacts.                                                                                                     | **Primary substrate.**                                                                                                                                       |
| **Harbor task format / Terminal-Bench** | A task is `instruction.md`, `task.toml`, `environment/`, `solution/`, and `tests/`; tests write `/logs/verifier/reward.txt` or `reward.json`. Tasks are documented as independent, isolated, reproducible. Source: <https://docs.harborframework.com/tasks/overview.md>. Terminal-Bench itself says tasks include an English instruction, verification test script, and oracle solution: <https://raw.githubusercontent.com/harbor-framework/terminal-bench-1/main/README.md>. | Direct fit for objective end-state requirements and oracle smoke tests.                                                                                                                                            | **Reuse format.** Do not adopt the public Terminal-Bench dataset as the main corpus because it measures general terminal competence, not bro lifecycle lift. |
| **Harbor custom agents**                | Custom agents can subclass `BaseInstalledAgent` or `BaseAgent`; custom classes are passed as `module.path:ClassName`; `configure()` is the right place for files/credentials/MCP setup that must happen every trial. Source: <https://docs.harborframework.com/agents/custom-agents.md>.                                                                                                                                                                                       | Needed for the bro arm.                                                                                                                                                                                            | **Implement one thin adapter per host agent**, preferably by composing/subclassing the existing host integration.                                            |
| **ATIF**                                | Harbor's trajectory format records messages, tool calls, observations, per-step metrics, aggregate token/cost/step metrics, and subagent trajectories; normally stored as `agent/trajectory.json`. Source: <https://docs.harborframework.com/agents/atif.md>.                                                                                                                                                                                                                  | Direct fit for tool calls, act rounds, retries/process inspection.                                                                                                                                                 | **Primary process-metric source.** Missing fields remain `null`, never zero.                                                                                 |
| **Harbor artifacts/results**            | Harbor collects declared artifacts after the agent phase and can transfer them into a separate verifier sandbox; trial artifacts include agent/verifier files, config, lock, logs, exceptions. Sources: <https://docs.harborframework.com/jobs/artifact-collection.md>, <https://docs.harborframework.com/results/view-job-results.md>.                                                                                                                                        | Direct fit for process artifacts and auditability.                                                                                                                                                                 | **Use for diffs, ledger files, verifier output, and failure bundles.**                                                                                       |
| **SWE-bench**                           | Real GitHub-issue benchmark; task is to produce a patch; Docker-based reproducible evaluation. Source: <https://raw.githubusercontent.com/SWE-bench/SWE-bench/main/README.md>.                                                                                                                                                                                                                                                                                                 | Methodologically useful (hidden tests, containerized patch evaluation), but its harness is oriented around patch prediction and public repository issues, not paired instrumentation of interactive coding agents. | **Reuse methodology, not the harness.** Optional external generalization check later.                                                                        |
| **Inspect AI**                          | Framework for LLM evaluations with prompt engineering, tool usage, multi-turn dialog, model-graded evals, and 200+ prebuilt evaluations. Source: <https://raw.githubusercontent.com/UKGovernmentBEIS/inspect_ai/main/README.md>.                                                                                                                                                                                                                                               | Strong research-grade evaluator, but using it would require implementing coding-agent execution/isolation adapters that Harbor already has.                                                                        | **Do not use for MVP.** Consider later for standardized model-level or judge evals.                                                                          |
| **Promptfoo**                           | Tests prompts, agents, and RAGs; declarative configs, CLI and CI/CD integration. Source: <https://github.com/promptfoo/promptfoo>.                                                                                                                                                                                                                                                                                                                                             | Good for regression-testing deterministic prompts/judges/router decisions; not sufficient as the main containerized coding-agent arena.                                                                            | **Complement only.**                                                                                                                                         |
| **DeepEval**                            | Pytest-like evaluation of LLM apps and agent trajectories. Source: <https://raw.githubusercontent.com/confident-ai/deepeval/main/README.md>.                                                                                                                                                                                                                                                                                                                                   | Possible local scoring library, but another framework dependency is unnecessary in MVP.                                                                                                                            | **Optional later.**                                                                                                                                          |
| **NVIDIA SkillEvaluator**               | Validates skills/plugins and explicitly compares runs with and without a skill; includes static checks and live evaluation tiers. Source: <https://raw.githubusercontent.com/NVIDIA/SkillEvaluator/main/README.md>.                                                                                                                                                                                                                                                            | Highly relevant to measuring whether individual bro skills create lift, but it does not replace the repository/task arena.                                                                                         | **Use as a later per-skill complement.**                                                                                                                     |
| **coding.sh**                           | Local observability for prompts, model calls, tool calls, file changes, cost, SQLite index, and conversion of failures into evals. Source: <https://raw.githubusercontent.com/jackulau/coding.sh/main/README.md>.                                                                                                                                                                                                                                                              | Strong dogfooding telemetry source, but observability is not independent adjudication.                                                                                                                             | **Optional telemetry cross-check**, not scorer.                                                                                                              |
| **Sverka**                              | Local-first check runner in the surrounding ecosystem.                                                                                                                                                                                                                                                                                                                                                                                                                         | A deterministic check runner could execute acceptance checks, but plain shell/pytest inside Harbor already does this. Adding Sverka would couple the benchmark to another adjacent project before proving need.    | **Not in MVP.** Revisit only if check definitions are reused across CI and arena.                                                                            |

## 4. Target experimental design

### 4.1 Questions and pre-registered endpoints

**Primary question:** for the same host coding agent, same exact model, same task, same tools, same resource/time/network constraints, and the same required end state, does adding bro improve outcomes?

Pre-register before running:

1. **Primary endpoint:** binary task success (`reward == 1`) under hidden objective verification.
2. **Secondary efficiency endpoints:** cost per successful task, wall time, input/output/cache tokens, context peak where measurable.
3. **Secondary process endpoints:** tool calls, act rounds, retries, duplicate work, abandoned work, human interventions.
4. **Secondary quality/process endpoints:** review findings without follow-up, validity of debt/spec/claim artifacts, verifier-reported policy violations.

Do not optimize for a composite score after seeing results. Multi-dimensional verifier details may be reported, but the primary outcome remains binary.

### 4.2 Arms

| Arm              | Meaning                                                                    | Required constraints                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bare`           | Existing Harbor coding-agent integration, no bro plugin/hooks/MCP/config.  | Same agent CLI version, model, prompt, timeout, image, resources, network, credentials class.                                                           |
| `bro`            | Same agent and model, plus pinned bro installation and host adapter/hooks. | The only intentional difference is bro presence/configuration. Bro version must be a pinned tarball/commit or npm version, never floating `npx latest`. |
| `native`         | Optional host-native hooks/skills/memory without bro.                      | Include only if it can be configured reproducibly; otherwise omit rather than fake equivalence.                                                         |
| premium baseline | Optional bare arm using a stronger/premium model.                          | Report as a reference ceiling/cost comparator, never as evidence that bro itself helps.                                                                 |

The corpus schema already permits `bare|bro|native` (`run-ledger.ts:13`), so no schema change is needed for the first three arms. A premium bare run is simply another `model` cohort.

### 4.3 Blocking, randomization, and repetition

- Experimental unit: `task × host-agent × model × repeat` block.
- Run both arms in every block. Interleave or randomize arm order within a block to reduce time drift and provider-load bias.
- Minimum pilot: 3 tasks × 1 inexpensive model × 2 arms × 5 repeats = **30 trials**. This is small enough for one person to operate.
- Full corpus target: 11 tasks × 2 models × 2 arms × 3 repeats = **132 trials**. The corpus documentation already says repeat index ≥1 and each task/agent/variant runs at least three times (`dogfood/benchmark/README.md:24-32`). Treat three repeats as the absolute floor, not a strong inferential sample.
- Record exact model identifier, provider, date, agent version, bro version, Harbor version, Docker image digest, task-pack content hash, timeout, retry count, and random order seed in a run manifest.
- Do not pretend paired trials share model seeds unless the host agent actually exposes deterministic seeds. If it does not, say so.

### 4.4 Isolation and contamination controls

Every task environment must:

1. Be a Docker image pinned by digest, with Node/toolchain/dependencies preinstalled where practical. Harbor supports Docker environments and resource/network configuration.
2. Create the starting repository with `git archive <revision>` or an equivalent export, then `git init` and one fresh commit. Never copy the original `.git` object database.
3. Strip future PR numbers/references from the instruction. Replace “implement PR #N” with a behavioral problem statement written before measurement.
4. Use network policy equal across arms. Prefer no network after environment construction; if package/model access requires network, allow only the required endpoints and do not allow source-repository browsing.
5. Provide no write credentials for GitHub/GitLab or the host machine. Model credentials should be sandbox-scoped and identical in capability across arms.
6. Keep verifier tests outside the agent-visible workspace until the verification phase. Harbor documents that it uploads `tests/` to `/tests/` **after the agent runs** and executes `tests/test.sh` as the verifier entrypoint (<https://docs.harborframework.com/tasks/verifier.md>); retain that boundary.
7. Include an oracle solution and prove it passes before any agent trial. Also include negative controls: empty workspace must fail; a deliberately broken patch must fail.

**Residual contamination gap:** public history tasks may be in model training data even after scrubbing. This cannot be solved by container isolation. Report it as a validity threat. Longer term, add private newly-authored tasks or post-cutoff tasks.

### 4.5 Equal end-state requirements

Both arms receive exactly the same instruction and must satisfy the same hidden verifier. The verifier writes a scalar reward plus structured details.

Minimum verifier layers for implementation tasks:

1. **Repository CI equivalent:** pinned commands from corpus, currently `npm run build`, `npm run typecheck`, `npm test` (`dogfood/benchmark/corpus.json:4-6`).
2. **Task-specific objective acceptance:** hidden tests or behavior checks derived from the reference PR but not identical to a public diff. Examples: rotate archive files and preserve newest bytes; reject tmp deletion across a mount boundary; preserve backpressure ordering.
3. **Anti-tamper checks:** tests must run from verifier-owned copies; verify no required files were deleted; detect test weakening or snapshot overwriting where practical.
4. **Process-artifact checks where applicable:** parse, do not merely check existence of, `.agents/review-debt/*`, specs, claim closure records, or other required artifacts.

Scalar reward rule: `1` only if all required criteria pass; otherwise `0`. Keep component scores in `reward-details.json` or equivalent for diagnosis. Harbor RewardKit can implement weighted/programmatic/judged criteria (<https://docs.harborframework.com/rewardkit/quick-start.md>), but plain shell/pytest is enough for MVP.

Verifier placement is an explicit tradeoff. Harbor supports shared verification and separate verifier environments; in a separate environment the agent filesystem is not inherited unless artifacts are declared (<https://docs.harborframework.com/tasks/verifier.md>). For the MVP, use shared verification for coding tasks because the verifier must compile the mutated workspace, but keep tests verifier-owned and record this as an anti-tamper limitation. Hardening step: move to a separate verifier image and transfer the workspace/declared artifacts once artifact size and dependency caching are understood.

### 4.6 Independent/blinded evaluation

- Objective success requires no human or LLM judgment and is blind by construction: the verifier sees only the final workspace/tests.
- Qualitative review or process quality, if scored, is secondary. Strip arm labels, randomize order, and present only the final diff plus declared process artifacts. Do not show trajectory text containing `bro` when blinding would be broken.
- Use either one independent human rater or a frozen premium-model judge with a rubric. If a model judge is used, evaluate judge reliability on a small human-labeled sample first. Promptfoo or Inspect AI can regression-test that judge prompt, but neither should become the primary runner.
- Subjective judgments must never override objective task failure.

### 4.7 Metrics and source-of-truth mapping

| Metric                            | Source in target runner                                                                     | Rule                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| success/outcome                   | Harbor verifier `reward.txt`/`reward.json`                                                  | `pass` only for full required reward; otherwise `fail`; use `partial` only for predefined partial outcomes, never for crashes.          |
| wall time                         | Harbor/orchestrator timestamps                                                              | Include agent + verifier separately if available; paired-result `wallMs` should mean end-to-end trial time.                             |
| time to green                     | first time verifier would pass if measurable; otherwise end-to-end pass time                | If continuous polling is not implemented, use trial completion time and document the approximation.                                     |
| cost                              | ATIF `final_metrics` or provider-backed agent telemetry                                     | If unknown, `null`; never estimate from zero. Prefer provider-reported usage plus a pinned price table only when direct cost is absent. |
| tokens                            | ATIF/provider usage input/output/cache fields                                               | Sum all model calls including subagents; missing cache fields stay null.                                                                |
| context peak                      | ATIF per-step metric if the agent integration exposes it                                    | Otherwise null. Do not infer precisely from final transcript length.                                                                    |
| tool calls                        | Count ATIF `tool_calls`, including embedded subagent trajectories                           | Define whether observations count (they should not).                                                                                    |
| act rounds                        | Count agent steps in ATIF                                                                   | Document host-specific mapping.                                                                                                         |
| retries                           | Harbor retry/error metadata plus explicit CLI retries in adapter                            | Harness retries for infrastructure failures are not agent retries; record separately.                                                   |
| human intervention                | operator log                                                                                | Required value is zero; any manual edit invalidates autonomy and must be counted or the row excluded.                                   |
| duplicate/abandoned work          | deterministic workspace/git artifact analysis where applicable                              | If no objective definition exists for a task, null.                                                                                     |
| review findings without follow-up | controlled seeded review fixture or post-merge observation window                           | Not measurable in pure implementation tasks; null rather than zero.                                                                     |
| control-plane calls               | count of intercepted/observed bro CLI/MCP/hook invocations in the bro arm; zero in bare arm | Requires wrapper or telemetry; do not infer from file existence.                                                                        |
| process artifacts                 | artifact manifest and parsers                                                               | Harbor artifact collection preserves files under trial artifacts (`artifact-collection` docs).                                          |

This mapping intentionally preserves the “unknown is not zero” rule already present in the corpus documentation (`dogfood/benchmark/README.md:27-32`) and collector tests (`benchmark.test.ts:128-166`).

## 5. Minimal architecture

```text
arena.config.json ──► task-pack generator ──► Harbor-format tasks
       │                     │                     ├─ instruction.md (sanitized)
       │                     │                     ├─ environment/Dockerfile (pinned)
       │                     │                     ├─ solution/solve.sh (oracle)
       │                     │                     └─ tests/test.sh + hidden acceptance
       │                     │
       │                     └─ snapshot exporter: git archive pinned revision → fresh git init
       │
       ├─ experiment scheduler/manifest writer
       │      randomizes task×model×repeat blocks, emits Harbor job configs
       │
       ├─ bare agent: existing Harbor agent integration
       └─ bro agent: same integration + pinned bro install/configure
                              │
                              ▼
                    Harbor run(s), isolated trials
                              │
        ┌─────────────────────┴─────────────────────┐
        ▼                                           ▼
verifier reward/details                       ATIF/artifacts/logs/config
        └─────────────────────┬─────────────────────┘
                              ▼
                independent normalizer/analyzer
                  ├─ paired-results.jsonl (bro schema-compatible)
                  ├─ report.md/json (standalone)
                  └─ failure bundles + contamination/manifest audit
```

### 5.1 Components to implement

1. **`arena export-tasks`**: read `dogfood/benchmark/corpus.json`; emit Harbor task directories. It must not use `packages/cli/src/benchmark/arena.ts`.
2. **`arena plan`**: emit one manifest and Harbor configs for bare/bro arms, repeats, and optional premium baseline.
3. **`bro agent adapter`**: thin subclass/composition around the Harbor host-agent integration. `configure()` installs/configures pinned bro, registers host hooks/MCP as appropriate, then invokes the same underlying run path as bare.
4. **`arena collect`**: parse Harbor result directories. Validate ATIF with Harbor's validator where available, but treat parsing failures as missing telemetry rather than trial success/failure.
5. **`arena report`**: standalone Python or TypeScript script. It may write rows conforming to `packages/cli/schemas/benchmark/paired-results.schema.json`, but must not invoke `bro self benchmark run --record`. Optionally, those rows can later be fed into bro for compatibility.

### 5.2 Why this remains independent when bro fails

- If bro installation fails in the bro arm, that trial is a bro-arm failure with captured exception artifacts. The bare arm and verifier are unaffected.
- If bro hooks crash or fail open, ATIF/artifacts record behavior; scoring does not depend on bro emitting telemetry.
- If the bro CLI cannot parse or report the final rows, the standalone analyzer still produces the report.
- The only intentional bro-dependent measurements are control-plane internals; missing internals become `null`, while objective success/cost/wall time still come from Harbor/provider sources.

## 6. Reflection evaluation as a separate experiment

Do not count stored lessons as learning. Reflection must be tested transfer-style:

1. **Phase A — source tasks:** run matched bare/bro trials on a small set of tasks with known failure modes. Collect whether/when bro produces `drill`, `wtf`, `learn`, memory, or lesson artifacts.
2. **Freeze material:** before Phase B, extract only the sanctioned persistent artifact that would realistically carry over. Record its content hash.
3. **Phase B — held-out near-neighbor tasks:** use new similar tasks prepared in advance: sibling historical PRs, deterministic mutations, or privately authored variants. They must not be the same task and must not expose Phase A answers.
4. **Compare transfer:** bare-no-memory vs bro-with-bro-memory. A useful additional control is bare-plus-plain-notes containing the same information, to distinguish bro mechanics from simply having notes.
5. **Measure recurrence objectively:** repeat the original failure trigger in hidden tests; count recurrence rate, time/cost to repair, and whether the agent invokes/uses the memory. Artifact existence is process evidence, not success.

This is **[Target]** for MVP-plus. It is not required for the first reliability/cost benchmark, but the corpus design should reserve near-neighbor tasks now so reflection can be tested without post-hoc task invention.

## 7. Implementation plan sized for one person

A five-working-day MVP is realistic if scope is held:

- **Day 1:** choose 3 diverse corpus tasks; write sanitized behavioral instructions; implement snapshot exporter without future git history; create Harbor task skeletons and oracle/negative-control verifiers.
- **Day 2:** build Docker images with pinned dependencies; run oracle pass and empty/sabotage fail controls; freeze image digests and task-pack hashes.
- **Day 3:** configure bare Harbor agent runs; implement the thin bro-enabled adapter/configuration for one host agent; smoke-test one repeat of each arm.
- **Day 4:** implement result normalizer: reward, timing, ATIF token/tool/step metrics, artifacts, null-preserving schema-compatible rows; implement standalone markdown/json report.
- **Day 5:** run pilot matrix (3 tasks × 1 model × 2 arms × 5 repeats), inspect failure bundles, fix harness bugs, freeze analysis definitions before any claim.

Not in those five days: multi-host support, live GitHub review fixtures, SkillEvaluator integration, coding.sh import, reflection transfer experiment, model-driven routing tests. Those are follow-ons.

## 8. Acceptance criteria for the arena itself

The runner is ready only when all of these pass:

1. Oracle solution passes every task in a clean environment.
2. Empty/no-op agent fails every task.
3. A sabotage patch that weakens tests or deletes required behavior fails.
4. The exported workspace contains no future refs/objects and no PR-number oracle references.
5. Bare and bro manifests differ only in the declared bro installation/configuration.
6. A deliberate bro install crash produces a failed bro trial with artifacts, while the collector and bare-arm analysis still complete.
7. ATIF missing cost/token fields produce `null`, not zero.
8. Result rows carry task id, pinned revision, model, agent/tool versions, repeat, arm, image digest, and task-pack hash.
9. Reports show raw outcomes and confidence/uncertainty or pilot warnings; no significance claim is generated from fewer than the predeclared number of repeats.
10. At least one independent reviewer can reproduce a trial verdict from preserved artifacts without running bro.

## 9. Reporting and statistics

Minimum report per cohort:

- success count / trials per `task × model × arm`;
- Wilson interval for success proportion, while acknowledging task clustering;
- median and IQR for wall time, cost, tokens, tool calls, act rounds;
- cost per successful task computed **only over rows with measured cost** (numerator and denominator restricted to the same measured subset); rows with missing cost never enter either side, and the excluded count/percent is reported beside the figure — a full-cohort cost is never implied when measurement is partial;
- paired repeat/block deltas for bro minus bare, but no causal significance claims in a small pilot;
- counts/percent missing for every nullable metric;
- infrastructure-failure count separated from agent/task failure;
- exact version/manifest table and contamination-control checklist.

Existing `buildBenchmarkReport` groups wall-clock points by task/model/variant, reports median/IQR/outcomes, averages duplicate bare baselines before pairing deltas, and marks pilots (`report.ts:71-128`). That is a useful starting shape, but the independent analyzer must add success/cost/missing-data reporting rather than relying on the current command.

## 10. What not to build

- Do not build a central bro-controlled supervisor that decides whether bro succeeded.
- Do not use the current shell-exit-code arena as evidence.
- Do not write a new generalized benchmark framework, leaderboard, or orchestration cloud.
- Do not require Sverka in the MVP. It may later be a convenient deterministic check packaging mechanism, but the evaluation boundary must remain host-agnostic.
- Do not use public benchmark performance (Terminal-Bench/SWE-bench) as a proxy for bro's lifecycle value. Those can test generalization, not the specific companion hypothesis.
- Do not treat model-driven routing or reflection as proven because formulas/skills exist. They remain **[Experimental]** until paired transfer/cost measurements exist.

## 11. Residual gaps and validity threats

1. **Host adapter feasibility:** Harbor documents custom installed agents, but the exact ease of subclassing each pre-integrated Claude/Codex adapter must be verified in implementation. If subclassing is brittle, use composition around the same CLI invocation rather than duplicating agent logic.
2. **Agent telemetry inconsistency:** ATIF supports metrics, but individual integrations may omit token/cost/context fields. Missing data must remain missing; cross-agent comparisons may be impossible even when bare-vs-bro within one host is valid.
3. **Public-task contamination:** public historical PR tasks may be memorized/pretraining-visible. Scrubbing PR references prevents trivial lookup but not memorization.
4. **Process-metrics construct validity:** `controlPlaneCalls`, duplicate work, abandoned work, and review findings need precise operational definitions per task family. Until then they should be nullable exploratory metrics.
5. **Review-gate realism:** pure local implementation tasks do not exercise real GitHub/GitLab review closure. A follow-up fixture needs a controlled fake/seeded review plane or carefully scoped live sandbox repository.
6. **Cost attribution:** provider-reported cost and agent-side estimated cost can disagree. One source must be predeclared; the other can be a cross-check.
7. **Small-sample inference:** even 3–5 repeats are noisy. The first output should be a measurement pipeline plus directional evidence, not a strong claim of superiority.

## 12. Bottom line

**[Target]** The minimum viable arena is not a new arena. It is a disciplined use of Harbor with sanitized Harbor-format tasks, one thin bro-enabled agent configuration, hidden objective verifiers, and an independent artifact normalizer. This directly fits the **[Intent]** product frame: bro remains a companion inside the agent environment, while evaluation is external and deterministic. It also satisfies the owner's stated **[Intent]** preference for deterministic code over repeated LLM calls: only the agents under test use models; orchestration and primary scoring do not.
