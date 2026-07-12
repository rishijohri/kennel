import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { kennelTrailers, parseKennelTrailers, blameLine } from './git'

/**
 * Proof of line→node blame: a node stamps its id/run into the commit trailer, and
 * any line of code can be traced back to the node that wrote it — the core of the
 * "which node produced this?" traceability question.
 */

describe('kennel commit trailers (pure)', () => {
  test('embeds and round-trips node/run ids', () => {
    const t = kennelTrailers('node-abc', 'run-xyz')
    const parsed = parseKennelTrailers(`kennel(Coder): add retry\n\n${t}`)
    assert.equal(parsed.nodeId, 'node-abc')
    assert.equal(parsed.runId, 'run-xyz')
  })

  test('returns undefined ids for a message without trailers', () => {
    const parsed = parseKennelTrailers('a normal commit\n\nwith a body but no trailers')
    assert.equal(parsed.nodeId, undefined)
    assert.equal(parsed.runId, undefined)
  })

  test('only matches a trailer at the start of a line, not an inline mention', () => {
    // A mid-line mention in prose must NOT be misread as a trailer.
    assert.equal(parseKennelTrailers('as noted Kennel-Node: foo appears inline').nodeId, undefined)
    // A real trailer line IS parsed.
    assert.equal(parseKennelTrailers('summary body\nKennel-Node: real-id\nKennel-Run: r1').nodeId, 'real-id')
  })
})

describe('blameLine (real repo)', () => {
  let repo: string
  function git(...args: string[]): string {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  }

  before(() => {
    repo = mkdtempSync(join(tmpdir(), 'kennel-blame-'))
    git('init')
    git('config', 'user.email', 'test@test.dev')
    git('config', 'user.name', 'Test')
    // Commit 1: base file, WITHOUT trailers (simulates a hand-made / pre-existing commit).
    writeFileSync(join(repo, 'app.ts'), 'export const base = 1\n')
    git('add', '-A')
    git('commit', '-m', 'initial import')
    // Commit 2: a "node" appends a line, WITH Kennel trailers.
    appendFileSync(join(repo, 'app.ts'), 'export const added = 2\n')
    git('add', '-A')
    git('commit', '-m', `kennel(Coder): add a constant\n\n${kennelTrailers('node-42', 'run-7')}`)
  })

  after(() => rmSync(repo, { recursive: true, force: true }))

  test('resolves a node-written line back to its node id and run id', async () => {
    // Line 2 is the appended line from the trailered commit.
    const res = await blameLine(repo, 'app.ts', 2)
    assert.ok(res)
    assert.equal(res!.nodeId, 'node-42')
    assert.equal(res!.runId, 'run-7')
  })

  test('a line from a commit without trailers returns the sha but no node id', async () => {
    // Line 1 came from the initial (untrailered) commit.
    const res = await blameLine(repo, 'app.ts', 1)
    assert.ok(res)
    assert.equal(res!.nodeId, undefined)
    assert.match(res!.commit, /^[0-9a-f]{7,40}$/)
  })

  test('returns null for a line that does not exist', async () => {
    const res = await blameLine(repo, 'app.ts', 9999)
    assert.equal(res, null)
  })
})
