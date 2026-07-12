import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pinNode, archiveNodeRef } from './git'

/**
 * Proof that node deletion is non-destructive at the git layer: an archived node's
 * commit stays reachable (never GC-eligible) under refs/kennel/archived/<id>, so
 * the deleted run's codebase state is fully recoverable — traceability can't be
 * silently shredded by a delete click.
 */

let repo: string

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

function refExists(ref: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', ref], { cwd: repo, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'kennel-archive-'))
  git('init')
  git('config', 'user.email', 'test@test.dev')
  git('config', 'user.name', 'Test')
  writeFileSync(join(repo, 'a.txt'), 'hello\n')
  git('add', '-A')
  git('commit', '-m', 'init')
})

after(() => rmSync(repo, { recursive: true, force: true }))

describe('archiveNodeRef (non-destructive deletion)', () => {
  test('moves a live pin to the archived namespace, keeping the commit reachable', async () => {
    const sha = git('rev-parse', 'HEAD')
    await pinNode(repo, 'node-1', sha)
    assert.ok(refExists('refs/kennel/node-1'), 'precondition: node is pinned')

    await archiveNodeRef(repo, 'node-1', sha)

    // Live pin is gone…
    assert.equal(refExists('refs/kennel/node-1'), false)
    // …archived pin exists and points at the same commit…
    assert.ok(refExists('refs/kennel/archived/node-1'))
    assert.equal(git('rev-parse', 'refs/kennel/archived/node-1'), sha)
    // …and the commit object is still present (recoverable).
    execFileSync('git', ['cat-file', '-e', sha], { cwd: repo }) // throws if missing
  })

  test('archiving is safe even if the node was never pinned (e.g. an errored node)', async () => {
    const sha = git('rev-parse', 'HEAD')
    assert.equal(refExists('refs/kennel/never-pinned'), false)

    // Must not throw — creates the archived ref from the authoritative commit.
    await archiveNodeRef(repo, 'never-pinned', sha)

    assert.ok(refExists('refs/kennel/archived/never-pinned'))
    assert.equal(git('rev-parse', 'refs/kennel/archived/never-pinned'), sha)
  })

  test('the archived commit survives aggressive GC (proves it is not orphaned)', async () => {
    const sha = git('rev-parse', 'HEAD')
    await archiveNodeRef(repo, 'gc-check', sha)
    // Prune everything unreachable, immediately — the archived ref must keep it.
    execFileSync('git', ['gc', '--prune=now', '--aggressive'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['cat-file', '-e', sha], { cwd: repo }) // throws if GC removed it
    assert.equal(git('rev-parse', 'refs/kennel/archived/gc-check'), sha)
  })
})
