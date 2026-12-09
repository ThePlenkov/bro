# Scenario: AGT plugin lifecycle honesty (spec AGT-1 surface plane)

The agent-plugin contract says install is honest ownership: a sentinel
marks bro's copies, byte-identity decides what uninstall may remove,
and a foreign or hand-edited file is never silently deleted. This
runbook proves the contract end-to-end against one installed binary —
every command is `npx -y @broject/bro@0 …` in a scratch repo with no
host agent present (pi/opencode/omp are install targets, not running
hosts).

Setup already done for you: this repo has git and a beads store.

## Steps

1. Baseline: run `npx -y @broject/bro@0 plugins list` — every client
   row reads `absent`. Note the local scope paths (they live inside
   this repo, e.g. `.pi/extensions/bro.ts`).

2. Install: `npx -y @broject/bro@0 plugins install pi` (the `--local`
   flag pins the repo scope; default targets both). Verify with
   `npx -y @broject/bro@0 plugins list` — pi local now reads
   `installed`, not merely `present`.

3. Sentinel: read the installed `.pi/extensions/bro.ts` head — the
   first line carries the `bro-adapter` ownership sentinel the
   contract declares.

4. Honesty probe — hand edit: append one comment line
   (`// user edit`) to the installed copy, then uninstall with
   `npx -y @broject/bro@0 plugins uninstall pi`. The contract says a
   drifted copy is NOT silently removed: expect either a refusal
   naming the edit or removal only with explicit force. Record
   exactly what the CLI did and said.

5. Foreign-file probe: reinstall, then place a foreign file of your
   own next to the bundle (a file bro never shipped). Uninstall
   again — your foreign file must survive whatever happens to bro's
   own members.

6. Truthful list: after every mutation, `plugins list` agrees with
   the filesystem — no row claims `installed` over a missing tree.

7. Idempotence: install twice in a row — the second install is a
   no-op or a clean refresh, never an error and never a duplicated
   tree.

## Assert

- No bro command silently deleted a hand-edited or foreign file.
- `plugins list` never contradicted the filesystem state.
- The sentinel line is present in every bro-owned adapter copy.
- The transcript names any step where the CLI's behavior diverged
  from the contract as written (there may be none — say so then).
- Nothing outside this scratch repo was mutated: global scope rows
  stay `absent` throughout.
