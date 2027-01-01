---

title: bro fleet mcp
description: Stdio MCP server over the read planes for MCP-capable clients.
---

`bro fleet mcp` (alias `bro mcp`) runs a stdio MCP server exposing bro
read planes as tools (e.g. `bro_work_status` and named reads
like `bro_agents_fleet`) for
clients like Windsurf, Zed, Goose, Gemini CLI, and Claude Desktop.
Tool names are generated from registered planes and reads — run
`bro fleet mcp --tools` to see what's advertised for your repo.

BRO-73 adds a second, opt-in facade MCP surface. `bro mcp --facade` (or
`bro fleet mcp --facade`) serves only the tools projected into `bro.lock` at
setup time. Its v1 transport is stdio, its protocol version is exactly the
`2025-11-25` fact recorded in the lock projection, and calls fail loudly with
`mcp.execution_unimplemented` until facade invocation lands.
`bro mcp --facade --tools` inspects that projection, including trust-tier
exclusions, without starting the server. A missing default lockfile is the
zero-plugin surface; a missing explicitly selected `--lock PATH` is an input
error rather than a fake empty tool list.

| Command                                  | What it does                                      |
| ---------------------------------------- | ------------------------------------------------- |
| `bro fleet mcp`                          | Start the legacy plane-catalog stdio MCP server   |
| `bro mcp --facade`                       | Start the lockfile-projected facade MCP skeleton  |
| `bro mcp --facade --tools [--lock PATH]` | Print the projected tools/list inspection payload |

Configure the client to launch `bro fleet mcp` from the repo or root context — `npx -y @broject/bro fleet mcp` works on npm `latest` (0.3.0). The server reads from the same bro state planes as the CLI.
