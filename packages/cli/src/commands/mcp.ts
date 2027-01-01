/** `bro mcp` — two explicitly separated stdio MCP surfaces.
 *
 *  The default is the legacy plane catalog (specs/bro-9rls.1.md): tools are
 *  generated from descriptors and gated by live capabilities, with exposure
 *  riding `mcp.planes` and backend selection on `connectors.*`.
 *
 *  `--facade` is the BRO-73 projection skeleton: it reads bro.lock once,
 *  mounts the setup-generated tool rows, and never constructs the live-plane
 *  catalog or reads bro config. Both surfaces share only the MCP stdio
 *  transport; neither is input to the other. */
import { defaultBroLockPath, hasHelpFlag, planes, printUsage } from '@broject/core'
import type { ExitCode } from '@broject/core'
import {
  catalogTools,
  loadProjectedMcpSurface,
  projectedToolsList,
  serveMcp,
  serveProjectedMcp,
} from '@broject/mcp'
import { VERSION } from '../version.ts'
import { flag, positionals } from './args.ts'

function usage(exitCode: ExitCode = 2): never {
  printUsage(
    `usage:
  bro mcp                 legacy stdio MCP server over the read planes
                          (register it in any MCP-capable client:
                          Windsurf, Zed, Goose, Gemini CLI, Copilot,
                          Claude Desktop — tools appear as bro_<plane>_<read>)
  bro mcp --facade        BRO-73 stdio MCP skeleton over the bro.lock
                          tool projection — no plane catalog or config input
  bro mcp --tools         print the generated legacy tools/list payload and exit
                          (capability-gated, same as a client's view)
  bro mcp --facade --tools
                          print the locked projection inspection payload and exit
  bro mcp --facade --lock PATH
                          read PATH instead of the default bro.lock location
  bro mcp --help`,
    exitCode
  )
}

const VALUE_FLAGS: ReadonlySet<string> = new Set(['--lock'])
const BOOL_FLAGS: ReadonlySet<string> = new Set(['--facade', '--tools'])

async function runProjectedMcp(argv: string[]): Promise<void> {
  const explicitLock = flag(argv, '--lock')
  const lockPath = explicitLock ?? defaultBroLockPath(process.cwd())
  const missingLock = explicitLock === undefined ? 'empty' : 'error'
  if (argv.includes('--tools')) {
    const surface = loadProjectedMcpSurface(lockPath, { missingLock })
    console.log(JSON.stringify(projectedToolsList(surface), null, 2))
    return
  }
  await serveProjectedMcp({ lockPath, missingLock, name: 'bro', version: VERSION })
}

async function runLegacyMcp(argv: string[]): Promise<void> {
  // Keep the compatibility surface behind lazy imports: facade dispatch never
  // calls it, and this module does not depend back on the plugin registry.
  const { loadBroConfig } = await import('../plugins.ts')
  await import('../planes/index.ts')
  const dir = process.cwd()
  const cfg = loadBroConfig(dir)
  const allow = cfg.mcp.planes as string[] | undefined
  const catalog = planes(dir, { connectors: cfg.connectors }).filter(
    p => allow === undefined || allow.includes(p.name)
  )
  if (argv.includes('--tools')) {
    console.log(JSON.stringify(await catalogTools(catalog), null, 2))
    return
  }
  await serveMcp({ catalog, name: 'bro', version: VERSION })
}

export async function runMcpCommand(argv: string[]): Promise<void> {
  if (hasHelpFlag(argv)) {
    usage(0)
  }
  if (positionals(argv, VALUE_FLAGS, { boolFlags: BOOL_FLAGS, strict: true }).length > 0) {
    usage(2)
  }
  if (argv.includes('--facade')) {
    await runProjectedMcp(argv)
    return
  }
  if (flag(argv, '--lock') !== undefined) usage(2)
  await runLegacyMcp(argv)
}
