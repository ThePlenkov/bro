/** `bro mcp --facade` e2e — the built CLI as a stdio MCP projection host:
 *  initialize → tools/list → loud skeleton tools/call from bro.lock only. */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type BroLock,
  createEmptyLock,
  createMcpToolsProjection,
  hashPluginTree,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS_PROJECTION_KEY,
  type QuerySlotContract,
  writeBroLockAtomic,
} from '@broject/core'
import { initRepo, inside, runCli } from './testrepo.ts'

interface ToolRow {
  name: string
  inputSchema: { type?: string }
}

interface RpcReply {
  id: number
  result?: Record<string, unknown> & {
    tools?: ToolRow[]
    content?: { type: string; text: string }[]
    isError?: boolean
    protocolVersion?: string
  }
}

const FACADE_QUERY: QuerySlotContract = {
  shape: 'query',
  id: 'task.query',
  semver: '1.0.0',
  supportedModes: ['multi'],
  merge: 'tagged-union',
  timeoutMs: 5_000,
  onError: 'fail-open-with-provenance',
  mcp: { description: 'Read task state.' },
}

function writeFacadeLock(root: string): string {
  const pluginDir = join(root, 'facade-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'index.js'), 'export {}\n')
  const tree = hashPluginTree(pluginDir)
  const lock: BroLock = createEmptyLock('0.3.4', '2026-01-01T00:00:00.000Z')
  const ref = '@broject/tasks'
  lock.slots[FACADE_QUERY.id] = { mode: 'multi', active: [ref], disabled: [] }
  lock.plugins[ref] = {
    version: '1.0.0',
    origin: pluginDir,
    trustTier: 'local',
    treeHash: tree.treeHash,
    manifest: tree.entries,
  }
  lock.projections[MCP_TOOLS_PROJECTION_KEY] = createMcpToolsProjection([FACADE_QUERY], lock.slots)
  const path = join(root, 'facade.lock')
  writeBroLockAtomic(path, lock)
  return path
}

const toolCall = (id: number, name: string, args: Record<string, unknown> = {}): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  })

function replyById(replies: RpcReply[], id: number): RpcReply {
  const reply = replies.find((row) => row.id === id)
  assert.ok(reply !== undefined)
  return reply
}

function resultOf(reply: RpcReply): NonNullable<RpcReply['result']> {
  assert.ok(reply.result !== undefined)
  return reply.result
}

function listedTools(reply: RpcReply): ToolRow[] {
  const tools = resultOf(reply).tools
  assert.ok(Array.isArray(tools))
  return tools as ToolRow[]
}

function firstReplyText(reply: RpcReply): string {
  const content = resultOf(reply).content
  assert.ok(Array.isArray(content))
  const first = content[0]
  assert.ok(first !== undefined)
  return first.text
}

function projectedSession(lockPath: string, cwd: string): RpcReply[] {
  const frames = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'e2e', version: '0' },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    toolCall(3, 'bro_task_query', { op: 'list', limit: 1 }),
  ].join('\n')
  const res = runCli(['mcp', '--facade', '--lock', lockPath], {
    cwd,
    input: `${frames}\n`,
  })
  assert.equal(res.code, 0, `bro mcp --facade exited ${res.code} — stderr: ${res.stderr}`)
  return res.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RpcReply)
}

describe('bro mcp --facade', () => {
  test('serves only the locked projection over stdio and calls fail loud as skeletons', () => {
    const { root, main } = initRepo('bro-mcp-e2e-facade-')
    const lockPath = writeFacadeLock(root)
    inside(main, root, () => {
      const replies = projectedSession(lockPath, main)
      assert.equal(resultOf(replyById(replies, 1)).protocolVersion, MCP_PROTOCOL_VERSION)
      const tools = listedTools(replyById(replies, 2))
      assert.deepEqual(
        tools.map((tool) => tool.name),
        ['bro_task_query']
      )
      const first = tools[0]
      assert.ok(first !== undefined)
      assert.equal(first.inputSchema.type, 'object')
      const payload = JSON.parse(firstReplyText(replyById(replies, 3))) as {
        error?: string
        slot?: string
      }
      assert.equal(payload.error, 'mcp.execution_unimplemented')
      assert.equal(payload.slot, FACADE_QUERY.id)
    })
  })

  test('an explicitly selected missing lock is a loud input error, never an empty surface', () => {
    const { root, main } = initRepo('bro-mcp-e2e-facade-missing-')
    inside(main, root, () => {
      const missing = join(root, 'missing.lock')
      const res = runCli(['mcp', '--facade', '--tools', '--lock', missing], { cwd: main })
      assert.notEqual(res.code, 0)
      assert.match(res.stderr, /explicit bro\.lock path does not exist/)
    })
  })

  test('facade inspection does not read the legacy bro config surface', () => {
    const { root, main } = initRepo('bro-mcp-e2e-facade-config-')
    const lockPath = writeFacadeLock(root)
    inside(main, root, () => {
      writeFileSync(join(main, 'bro.config.json'), '{ not valid json')
      const res = runCli(['mcp', '--facade', '--tools', '--lock', lockPath], { cwd: main })
      assert.equal(res.code, 0, res.stderr)
      const payload = JSON.parse(res.stdout) as { tools: { name: string }[] }
      assert.deepEqual(
        payload.tools.map((tool) => tool.name),
        ['bro_task_query']
      )
    })
  })

  test('--tools prints projection provenance without plane-catalog tools', () => {
    const { root, main } = initRepo('bro-mcp-e2e-facade-tools-')
    const lockPath = writeFacadeLock(root)
    inside(main, root, () => {
      const res = runCli(['fleet', 'mcp', '--facade', '--tools', '--lock', lockPath], { cwd: main })
      assert.equal(res.code, 0, res.stderr)
      const payload = JSON.parse(res.stdout) as {
        lockPresent: boolean
        protocolVersion: string
        transports: string[]
        tools: { name: string }[]
        excluded: unknown[]
      }
      assert.equal(payload.lockPresent, true)
      assert.equal(payload.protocolVersion, MCP_PROTOCOL_VERSION)
      assert.deepEqual(payload.transports, ['stdio'])
      assert.deepEqual(
        payload.tools.map((tool) => tool.name),
        ['bro_task_query']
      )
      assert.deepEqual(payload.excluded, [])
    })
  })
})
