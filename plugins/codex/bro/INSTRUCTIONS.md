# bro on Codex

In this chat, Codex commands own the session. bro keeps the books: durable tasks, claims, PR gates, review debt, drill frames, and fleet state.

| When                             | Codex                 | Bro                                                   |
| -------------------------------- | --------------------- | ----------------------------------------------------- |
| A target that must survive turns | /goal                 | repo seed, hosts without /goal                        |
| Design before code               | /plan                 |                                                       |
| Parallel work inside this chat   | subagent, then /agent | a beads worker that must outlive the chat: bro agents |
| A background shell               | /ps, then /stop       |                                                       |
| Another approach, this chat kept | /fork or /side        | a git worktree                                        |
| The open PR                      | bro act               | /review is the working tree                           |
