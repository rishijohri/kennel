import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  judgeCheck,
  deriveAgenticStatus,
  outcomeForStatus,
  defaultAcceptChecksFromPackageJson,
  stubSmell,
  addedLinesOfDiff,
  runAcceptChecks
} from './verify'
import type { Verification } from '@shared/types'

describe('judgeCheck', () => {
  test('exit-zero (default) passes only on exit 0', () => {
    assert.equal(judgeCheck({ command: 'x' }, 0, ''), true)
    assert.equal(judgeCheck({ command: 'x' }, 1, ''), false)
    assert.equal(judgeCheck({ command: 'x' }, null, ''), false)
  })
  test('exit-nonzero passes on any nonzero', () => {
    assert.equal(judgeCheck({ command: 'x', expect: 'exit-nonzero' }, 1, ''), true)
    assert.equal(judgeCheck({ command: 'x', expect: 'exit-nonzero' }, 0, ''), false)
  })
  test('output-contains / output-matches', () => {
    assert.equal(judgeCheck({ command: 'x', expect: 'output-contains', pattern: 'PASS' }, 0, 'all PASS'), true)
    assert.equal(judgeCheck({ command: 'x', expect: 'output-contains', pattern: 'PASS' }, 0, 'nope'), false)
    assert.equal(judgeCheck({ command: 'x', expect: 'output-matches', pattern: '\\d+ passing' }, 0, '12 passing'), true)
  })
  test('an invalid regex fails the check rather than throwing', () => {
    assert.equal(judgeCheck({ command: 'x', expect: 'output-matches', pattern: '(' }, 0, 'anything'), false)
  })
})

describe('deriveAgenticStatus — THE INVARIANT', () => {
  const passed: Verification = { status: 'passed', checks: [], ranAt: 0 }
  const failed: Verification = { status: 'failed', checks: [], ranAt: 0 }
  const unchecked: Verification = { status: 'unchecked', checks: [], ranAt: 0 }

  test('a node that changed NO code is done regardless of verification', () => {
    assert.equal(deriveAgenticStatus(0, unchecked), 'done')
    assert.equal(deriveAgenticStatus(0, failed), 'done')
  })
  test('a code-changing node is done ONLY when verification passed', () => {
    assert.equal(deriveAgenticStatus(3, passed), 'done')
  })
  test('a code-changing node with failed OR unchecked verification is unverified', () => {
    assert.equal(deriveAgenticStatus(3, failed), 'unverified')
    assert.equal(deriveAgenticStatus(3, unchecked), 'unverified')
  })
})

describe('outcomeForStatus (harness overrides the model self-report)', () => {
  test('maps status to the digest outcome the harness records', () => {
    assert.equal(outcomeForStatus('done'), 'done')
    assert.equal(outcomeForStatus('unverified'), 'partial')
    assert.equal(outcomeForStatus('error'), 'blocked')
  })
})

describe('defaultAcceptChecksFromPackageJson', () => {
  test('prefers typecheck, then tsc, then build', () => {
    assert.deepEqual(defaultAcceptChecksFromPackageJson({ scripts: { typecheck: 'tsc', build: 'x' } }), [
      { command: 'npm run typecheck', expect: 'exit-zero' }
    ])
    assert.deepEqual(defaultAcceptChecksFromPackageJson({ scripts: { build: 'vite build' } }), [
      { command: 'npm run build', expect: 'exit-zero' }
    ])
  })
  test('NEVER uses the test script (npm placeholder exits 1 and would fail every node)', () => {
    assert.deepEqual(defaultAcceptChecksFromPackageJson({ scripts: { test: 'echo no tests && exit 1' } }), [])
  })
  test('no scripts / malformed ⇒ no default (node becomes unchecked, not falsely done)', () => {
    assert.deepEqual(defaultAcceptChecksFromPackageJson({}), [])
    assert.deepEqual(defaultAcceptChecksFromPackageJson(null), [])
  })
})

describe('stubSmell', () => {
  test('flags common stub/placeholder markers in added lines', () => {
    const smells = stubSmell([
      '  // TODO: implement this',
      "  throw new Error('not implemented')",
      '  return realValue',
      '  raise NotImplementedError'
    ])
    assert.ok(smells.includes('TODO'))
    assert.ok(smells.includes('stub throw') || smells.includes('"not implemented"'))
    assert.ok(smells.includes('NotImplementedError'))
  })
  test('clean code produces no smells', () => {
    assert.deepEqual(stubSmell(['export function add(a, b) { return a + b }']), [])
  })
  test('addedLinesOfDiff extracts + lines, excluding the +++ header', () => {
    const diff = '--- a/x\n+++ b/x\n@@\n+const a = 1\n-old\n+const b = 2\n unchanged'
    assert.deepEqual(addedLinesOfDiff(diff), ['const a = 1', 'const b = 2'])
  })
})

describe('runAcceptChecks — the harness runs commands for real (cannot be faked)', () => {
  let dir: string
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'kennel-verify-'))
  })
  after(() => rmSync(dir, { recursive: true, force: true }))

  const signal = new AbortController().signal

  test('empty checks ⇒ unchecked', async () => {
    const v = await runAcceptChecks(dir, [], signal, 1)
    assert.equal(v.status, 'unchecked')
    assert.equal(v.checks.length, 0)
  })
  test('a passing command ⇒ passed', async () => {
    const v = await runAcceptChecks(dir, [{ command: 'exit 0' }], signal, 1)
    assert.equal(v.status, 'passed')
    assert.equal(v.checks[0].exitCode, 0)
    assert.equal(v.checks[0].passed, true)
  })
  test('a failing command ⇒ failed, with the real exit code', async () => {
    const v = await runAcceptChecks(dir, [{ command: 'exit 3' }], signal, 1)
    assert.equal(v.status, 'failed')
    assert.equal(v.checks[0].exitCode, 3)
    assert.equal(v.checks[0].passed, false)
  })
  test('ALL checks must pass — one failure fails the verdict', async () => {
    const v = await runAcceptChecks(dir, [{ command: 'exit 0' }, { command: 'exit 1' }], signal, 1)
    assert.equal(v.status, 'failed')
  })
  test('output-contains judges real command output', async () => {
    const v = await runAcceptChecks(
      dir,
      [{ command: 'echo TESTS-OK', expect: 'output-contains', pattern: 'tests-ok' }],
      signal,
      1
    )
    assert.equal(v.status, 'passed')
  })
  test('a command that cannot even spawn ⇒ failed (not a crash)', async () => {
    const v = await runAcceptChecks(dir, [{ command: 'this-binary-does-not-exist-xyz' }], signal, 1)
    assert.equal(v.status, 'failed')
    assert.notEqual(v.checks[0].exitCode, 0)
  })

  test('an already-aborted run runs nothing and is never falsely passed', async () => {
    const ac = new AbortController()
    ac.abort()
    // Two passing checks, but the signal is already aborted: the loop runs none,
    // so the verdict must be `unchecked` (inconclusive) — NOT `passed`.
    const v = await runAcceptChecks(dir, [{ command: 'exit 0' }, { command: 'exit 0' }], ac.signal, 1)
    assert.notEqual(v.status, 'passed')
    assert.equal(v.checks.length, 0)
  })

  test('aborting mid-run after a passing check does not earn passed', async () => {
    const ac = new AbortController()
    // Start the run WITHOUT awaiting; the middle `sleep` holds it open.
    const pending = runAcceptChecks(
      dir,
      [{ command: 'exit 0' }, { command: 'sleep 30' }, { command: 'exit 0' }],
      ac.signal,
      1
    )
    // Abort while the sleep check is in flight — it gets SIGKILLed and settles,
    // then the loop breaks. A partial [passed] prefix must NOT become `passed`.
    setTimeout(() => ac.abort(), 200)
    const res = await pending
    assert.notEqual(res.status, 'passed')
  })
})
