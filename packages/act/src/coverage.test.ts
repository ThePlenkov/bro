import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { scrubEnv } from '@broject/core'
import { terminalCoverage } from './coverage.ts'
import { writeHandoff } from './handoff.ts'
import { watchBegin, watchEnd } from './pending-watch.ts'
import { tmpDir } from './testtmp.ts'

after(scrubEnv())

function stateRoot(): { dir: string; root: string } {
  const root = tmpDir('bro-coverage-')
  const dir = join(root, 'checkout')
  mkdirSync(dir, { recursive: true })
  process.env.BRO_STATE_DIR = join(root, 'state')
  return { dir, root }
}

const t = { repo: 'o/r', pr: 42 }

function writeCacheState(root: string, pr: number, state: string): void {
  const dir = join(root, 'state', 'bro', 'act-state')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${encodeURIComponent('o/r')}-${pr}.json`),
    JSON.stringify({ fetchedAt: Date.now(), state: { pr, state } })
  )
}

test('no mechanisms, no terminal observation → uncovered, assume-open', async () => {
  const { dir } = stateRoot()
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.covered, false)
  assert.equal(cov.terminal, null)
  assert.deepEqual(cov.mechanisms, [])
})

test('a recorded handoff covers — mechanism named for the evidence line', async () => {
  const { dir } = stateRoot()
  writeHandoff(dir, 42, { owner: 'petr', blockers: ['ci failing'] })
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.covered, true)
  assert.equal(cov.handoff, true)
  assert.ok(cov.mechanisms.includes('handoff'))
})

test('a live watch marker covers; ending it uncovers', async () => {
  const { dir } = stateRoot()
  const path = watchBegin(dir, {
    pr: 42,
    link: '[#42](https://github.com/o/r/pull/42)',
    merge: true,
    timeoutMin: 45,
  })
  assert.ok(path !== null)
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.watch, true)
  assert.equal(cov.covered, true)
  watchEnd(path)
  const after2 = await terminalCoverage(dir, t)
  assert.equal(after2.covered, false)
})

test('a terminal cache observation covers even with zero mechanisms (bro#1623 open-state)', async () => {
  const { dir, root } = stateRoot()
  writeCacheState(root, 42, 'MERGED')
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.terminal, 'MERGED')
  assert.equal(cov.covered, true)
  assert.deepEqual(cov.mechanisms, [])
})

test('an OPEN cache observation is not a terminal answer', async () => {
  const { dir, root } = stateRoot()
  writeCacheState(root, 42, 'OPEN')
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.terminal, null)
  assert.equal(cov.covered, false)
})

test('a cache entry for a different PR never answers for this one', async () => {
  const { dir, root } = stateRoot()
  writeCacheState(root, 43, 'MERGED')
  const cov = await terminalCoverage(dir, t)
  assert.equal(cov.terminal, null)
  assert.equal(cov.covered, false)
})
