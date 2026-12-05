const steps = [
  {
    title: '1 — Claim work',
    intent: 'Start from the task store, then create the branch that will carry the work.',
    commands: `npx @broject/bro next
BEAD="<bead-id>"  # replace <bead-id> with the ID from the claimed work order
git switch -c "work/$BEAD"  # bro next does not cut a branch — create one first`,
  },
  {
    title: '2 — Implement and open the PR',
    intent: 'Stage deliberately, publish the branch, and open the change for review.',
    commands: `git add -A
git diff --cached  # skim what's staged — intended changes only, no secrets
git commit -m "$BEAD: <summary>"
git push -u origin HEAD
gh pr create --fill  # GitHub; GitLab remotes: glab mr create — the gate inspects either`,
  },
  {
    title: '3 — Drive the review gate',
    intent: 'Check the gate, work its threads, and merge only after it reports green.',
    commands: `PR="<pr-number>"  # replace with the PR opened above; an explicit target is required
npx @broject/bro act status "$PR"   # prints exit_gate=OK|BLOCKED; BLOCKED exits nonzero
npx @broject/bro act threads "$PR"  # work unresolved threads
#    resolve with: bro act resolve --thread <THREAD_ID> [--comment "..."]
#    or reply with: bro act reply --thread <THREAD_ID> --comment "..."
#    then re-check bro act status "$PR" until exit_gate=OK
npx @broject/bro act merge "$PR" --bead "$BEAD"  # merge only when green; closes the bead`,
  },
  {
    title: '4 — Sweep the debt',
    intent: 'Harvest leftovers from earlier merged PRs so follow-up work stays visible.',
    commands: `npx @broject/bro debt prs
npx @broject/bro debt collect
npx @broject/bro debt status
npx @broject/bro debt next`,
  },
] as const;

export function ScenarioSteps() {
  return (
    <div className="scenario-steps">
      {steps.map(step => (
        <section className="scenario-step" key={step.title}>
          <h3>{step.title}</h3>
          <p>{step.intent}</p>
          <pre className="code-block">{step.commands}</pre>
        </section>
      ))}
    </div>
  );
}
