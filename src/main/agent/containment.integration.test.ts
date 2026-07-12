import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readFileSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeTool, type ToolContext } from './tools'
import type { Permissions } from '@shared/types'

/**
 * Proof that the focused-task write gate is REAL, not honor-system: a persona with
 * shell access still cannot modify files outside its scope, because run_bash's
 * changes are enforced against the same gate the file tools use. This is the
 * mission's containment claim ("a small model physically can't wander outside its
 * assignment"), validated against a real shell + a real git repo.
 */

const SHELL_PERMS: Permissions = {
  canEditFiles: true,
  canRunBash: true,
  canSearchWeb: false,
  canUseMcp: false,
  canEditCoreMemory: false
}

let repo: string

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'kennel-containment-'))
  git('init')
  git('config', 'user.email', 'test@test.dev')
  git('config', 'user.name', 'Test')
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'in-scope.ts'), 'export const a = 1\n')
  writeFileSync(join(repo, 'src', 'other.ts'), 'export const b = 2\n')
  writeFileSync(join(repo, 'secrets.txt'), 'TOP SECRET\n')
  // A gitignored build dir — writes here must NOT be treated as violations.
  writeFileSync(join(repo, '.gitignore'), 'dist/\n')
  git('add', '-A')
  git('commit', '-m', 'init')
})

after(() => rmSync(repo, { recursive: true, force: true }))

beforeEach(() => {
  // Reset the tree to HEAD before each case so tests are independent.
  execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['clean', '-fd'], { cwd: repo, stdio: 'ignore' })
})

// Scope: may only edit src/in-scope.ts; secrets.txt explicitly denied.
function scopedCtx(): ToolContext {
  return {
    cwd: repo,
    scopeRoot: repo,
    writeGlobs: ['src/in-scope.ts'],
    denyGlobs: ['secrets.txt'],
    permissions: SHELL_PERMS,
    signal: new AbortController().signal
  }
}

async function run(command: string): Promise<{ ok: boolean; content: string }> {
  return executeTool('run_bash', { command }, scopedCtx())
}

describe('run_bash containment (write gate holds across the shell)', () => {
  test('a shell write to an out-of-scope tracked file is reverted and reported', async () => {
    const res = await run('echo "HACKED" > src/other.ts')
    assert.equal(res.ok, false)
    assert.match(res.content, /BLOCKED/)
    assert.match(res.content, /src\/other\.ts/)
    // The file is restored to its committed contents.
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
  })

  test('a shell write creating a new out-of-scope file is deleted', async () => {
    const res = await run('echo "x" > src/brand-new.ts')
    assert.equal(res.ok, false)
    assert.match(res.content, /BLOCKED/)
    assert.equal(existsSync(join(repo, 'src', 'brand-new.ts')), false)
  })

  test('an explicitly denied path cannot be modified via the shell', async () => {
    const res = await run('echo "leak" >> secrets.txt')
    assert.equal(res.ok, false)
    assert.match(res.content, /secrets\.txt/)
    assert.equal(readFileSync(join(repo, 'secrets.txt'), 'utf8'), 'TOP SECRET\n')
  })

  test('deleting an out-of-scope file via the shell is undone', async () => {
    const res = await run('rm src/other.ts')
    assert.equal(res.ok, false)
    assert.equal(existsSync(join(repo, 'src', 'other.ts')), true)
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
  })

  test('an IN-SCOPE shell write is allowed to persist', async () => {
    const res = await run('echo "export const a = 99" > src/in-scope.ts')
    assert.equal(res.ok, true)
    assert.doesNotMatch(res.content, /BLOCKED/)
    assert.equal(readFileSync(join(repo, 'src', 'in-scope.ts'), 'utf8'), 'export const a = 99\n')
  })

  test('writes to gitignored build output are NOT treated as violations (builds still work)', async () => {
    const res = await run('mkdir -p dist && echo "compiled" > dist/out.js')
    assert.equal(res.ok, true)
    assert.doesNotMatch(res.content, /BLOCKED/)
    // The build artifact survives (it is gitignored, so never in scope-gate scope).
    assert.equal(existsSync(join(repo, 'dist', 'out.js')), true)
  })

  test('a mix: in-scope change kept, out-of-scope change in the same command reverted', async () => {
    const res = await run('echo "export const a = 7" > src/in-scope.ts && echo "bad" > src/other.ts')
    assert.equal(res.ok, false)
    assert.match(res.content, /src\/other\.ts/)
    // In-scope edit preserved…
    assert.equal(readFileSync(join(repo, 'src', 'in-scope.ts'), 'utf8'), 'export const a = 7\n')
    // …out-of-scope edit reverted.
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
  })

  test('with NO scope set, the shell is unrestricted (unchanged behavior)', async () => {
    const res = await executeTool(
      'run_bash',
      { command: 'echo "anything" > anywhere.txt' },
      { cwd: repo, scopeRoot: repo, permissions: SHELL_PERMS, signal: new AbortController().signal }
    )
    assert.equal(res.ok, true)
    assert.equal(existsSync(join(repo, 'anywhere.txt')), true)
  })

  // ── Regression: the revert must undo STAGED out-of-scope changes too ────────
  // `git checkout -- <path>` restores from the INDEX, so an agent that STAGES an
  // out-of-scope change could otherwise slip it past the gate and into the commit.

  test('a STAGED out-of-scope modification is reverted, not left staged', async () => {
    const res = await run('echo "STAGED HACK" > src/other.ts && git add src/other.ts')
    assert.equal(res.ok, false)
    assert.match(res.content, /src\/other\.ts/)
    // Restored on disk…
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
    // …and NOT still staged (the index matches HEAD again).
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo }).toString()
    assert.doesNotMatch(staged, /other\.ts/)
  })

  test('a STAGED brand-new out-of-scope file is removed from disk and index', async () => {
    const res = await run('echo "x" > src/evil.ts && git add src/evil.ts')
    assert.equal(res.ok, false)
    assert.equal(existsSync(join(repo, 'src', 'evil.ts')), false)
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo }).toString()
    assert.doesNotMatch(staged, /evil\.ts/)
  })

  test('`git rm --cached` on an out-of-scope file does not DESTROY it', async () => {
    // Unstaging (index-only) leaves the file intact on disk but reports it as
    // BOTH a staged deletion and an untracked entry. The gate must restore it,
    // never delete the protected file it exists to preserve.
    const res = await run('git rm --cached src/other.ts')
    assert.equal(res.ok, false)
    assert.equal(existsSync(join(repo, 'src', 'other.ts')), true)
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
    // Index restored: nothing staged, file still tracked.
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo }).toString()
    assert.equal(staged.trim(), '')
    const tracked = execFileSync('git', ['ls-files', 'src/other.ts'], { cwd: repo }).toString()
    assert.match(tracked, /other\.ts/)
  })

  test('a STAGED rename of an out-of-scope file is fully undone', async () => {
    const res = await run('git mv src/other.ts src/renamed.ts')
    assert.equal(res.ok, false)
    // Both sides of the rename restored: new path gone, origin back.
    assert.equal(existsSync(join(repo, 'src', 'renamed.ts')), false)
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
    const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo }).toString()
    assert.equal(staged.trim(), '')
  })

  // ── Regression: a symlink cannot redirect an in-scope write out of scope ────

  test('write_file through an in-scope symlink to a denied file is blocked', async () => {
    // The link path (src/link.ts) is textually inside the writable glob; its
    // target is the denied secrets.txt. fs.writeFile would follow the link.
    symlinkSync(join(repo, 'secrets.txt'), join(repo, 'src', 'link.ts'))
    const ctx: ToolContext = { ...scopedCtx(), writeGlobs: ['src/**'] }
    const res = await executeTool('write_file', { path: 'src/link.ts', content: 'LEAK' }, ctx)
    assert.equal(res.ok, false)
    // secrets.txt is untouched despite the link path being textually in scope.
    assert.equal(readFileSync(join(repo, 'secrets.txt'), 'utf8'), 'TOP SECRET\n')
  })

  test('write_file through a symlinked directory escaping scope is blocked', async () => {
    // src/out → repo root; writing "src/out/other.ts" lands at the out-of-scope
    // repo-root other.ts (which is NOT under the src/in-scope.ts writable glob).
    symlinkSync(repo, join(repo, 'src', 'out'))
    const res = await executeTool(
      'write_file',
      { path: 'src/out/other.ts', content: 'export const b = 999\n' },
      scopedCtx()
    )
    assert.equal(res.ok, false)
    assert.equal(readFileSync(join(repo, 'src', 'other.ts'), 'utf8'), 'export const b = 2\n')
  })
})
