"""Bead implementation worker — one lite shared-VM agent per bead unit.

The orchestrator edits UNITS below (list of dicts: bead, title, prompt)
and runs: run_workflow(script_path=this file, workflow_name='bead-implement').
Shared-VM per the user's explicit instruction: 'shared VM workflows (free)'.
"""

import asyncio

# Orchestrator-filled units. Each prompt must be self-contained: the bead
# text verbatim, investigation hints, requirements, PR instructions.
UNITS: list[dict] = [
  {
    "id": "convoy-ixs2g-supervision",
    "beads": ["bro-fzfqn", "bro-g0d7m", "bro-1vtmf"],
    "title": "supervision seam convoy steps: supervise() facade, omp-native poll+steer wake, loop+land rewired (bro-ixs2g molecule)",
    "notes": "Three ordered molecule steps of the bro-ixs2g convoy — implement them SERIALLY in one branch in molecule order: (1) bro-fzfqn supervise() facade — capability probe + detached fallback, act-wait rewired; (2) bro-g0d7m omp-native supervision — extension poll timer + steer-message wake for armed waits; (3) bro-1vtmf loop+land supervision onto the facade. Check `bd show <id>` for each step's full text before implementing it. One PR for the whole chain is acceptable since later steps build on earlier ones; alternatively stack if natural. Close nothing — the gate closes beads.",
  },
  {
    "id": "bro-vjd56",
    "beads": ["bro-vjd56"],
    "title": "PR cleanup campaign: serial review-agent per mergeable PR",
    "notes": "Check `bd show bro-vjd56` first — assess whether the merge-gate treadmill (bro merge driving fixer waves) already satisfies this campaign; if the bead's design is distinct and still needed, implement it; if satisfied/obsolete, say so in the final report instead of opening a PR and DO NOT force a vacuous change.",
  },
]

SCHEMA = {
    "type": "object",
    "properties": {
        "pr": {"type": "number"},
        "branch": {"type": "string"},
        "status": {"type": "string"},
        "summary": {"type": "string"},
    },
    "required": ["status", "summary"],
}

COMMON = """
SHARED-MACHINE RULES (you run on the orchestrator's VM):
- Work in your OWN git worktree: `cd /home/ubuntu/repos/bro && git worktree add ../bro-worktrees/<slug> origin/main -b devin/<slug>` — never touch the main checkout or other worktrees.
- Do NOT switch branches in the main checkout, restart services, or touch files outside your worktree.
- Setup in your worktree — DISK IS SCARCE (124GB VM, waves fill it): hardlink-copy the main checkout's install instead of a fresh one: `cp -al /home/ubuntu/repos/bro/node_modules node_modules 2>/dev/null || npm install --no-audit --no-fund -q` (cp -al is instant and costs ~zero disk; fall back to real install only if the copy fails or deps mismatch), then `npx nx run-many -t build --exclude='skills-*,.devin-*'` BEFORE tests. When your PR is open and you have nothing left to fix, remove your worktree (`git worktree remove --force` from the main checkout) — leave no gigabyte corpses.
- Tests: `node --import tsx --test <file>` from the package dir; tsc: `node node_modules/typescript/bin/tsc --noEmit -p packages/<pkg>` from worktree root.
- PR via `gh api repos/ThePlenkov/bro/pulls -f title=... -f head=... -f base=main -f body=...` (gh pr create is broken). `gh pr ready <n>`. NEVER merge — the orchestrator runs the merge gate.
- biome pre-commit hook reformats staged files — if a test suddenly mismatches after commit, re-read the formatted file.
- Report status 'pr' with the pr number when the PR is open and ready, or 'failed'/'blocked' with the reason in summary.
"""


async def implement(unit):
    prompt = unit["prompt"] + COMMON
    return await agent(
        prompt,
        phase="implement",
        schema=SCHEMA,
        label=unit["bead"],
        mode="lite",
        vm_mode="shared",  # user instruction: 'shared VM workflows ( free )'
        soft_time_limit_minutes=45,
    )


async def main():
    await register_workflow({
        "name": "bead-implement",
        "description": "Implement beads on shared-VM lite agents, one PR each",
        "soft_time_limit_minutes": 45,
        "phases": [
            {"title": "implement", "detail": "one agent per bead unit",
             "labels": [u["bead"] for u in UNITS]},
        ],
    })
    results = await parallel([lambda u=u: implement(u) for u in UNITS])
    for unit, result in zip(UNITS, results):
        log(f"{unit['bead']}: {result.get('status')} pr={result.get('pr')} — {result.get('summary', '')[:120]}")

asyncio.run(main())
