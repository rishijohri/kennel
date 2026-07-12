import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRepoMap, formatRepoMap } from './repo-index'

// ---------------------------------------------------------------------------
// Fixture: a REAL temporary git repo (not mocked) with an interconnected file
// graph so importance ranking has something genuine to measure:
//   - core.ts        defines `CoreWidget` and `helperFn`, used by 4 other files
//   - consumerA/B/C/D.ts   each reference `CoreWidget` and/or `helperFn`
//   - orphan.ts      defines `LonelyThing`, referenced by nobody
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

let repoDir: string
let headSha: string

function setupFixture(): { repoDir: string; headSha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kennel-repo-index-test-'))

  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'test@kennel.dev'])
  git(dir, ['config', 'user.name', 'Kennel Test'])

  writeFileSync(
    join(dir, 'core.ts'),
    [
      'export class CoreWidget {',
      '  render() { return "core" }',
      '}',
      '',
      'export function helperFn(x: number): number {',
      '  return x + 1',
      '}',
      ''
    ].join('\n')
  )

  for (const name of ['consumerA', 'consumerB', 'consumerC', 'consumerD']) {
    writeFileSync(
      join(dir, `${name}.ts`),
      [
        `import { CoreWidget, helperFn } from './core'`,
        '',
        `export function use${name}() {`,
        '  const w = new CoreWidget()',
        '  return helperFn(1) + (w ? 1 : 0)',
        '}',
        ''
      ].join('\n')
    )
  }

  writeFileSync(
    join(dir, 'orphan.ts'),
    [
      'export class LonelyThing {',
      '  wave() { return "hi" }',
      '}',
      ''
    ].join('\n')
  )

  // Vendor/build dirs must be skipped even if committed.
  mkdirSync(join(dir, 'node_modules', 'somepkg'), { recursive: true })
  writeFileSync(
    join(dir, 'node_modules', 'somepkg', 'index.js'),
    'export function shouldNeverBeScanned() { return 1 }\n'
  )

  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'fixture: interconnected repo'])
  const sha = git(dir, ['rev-parse', 'HEAD']).trim()

  return { repoDir: dir, headSha: sha }
}

const fixture = setupFixture()
repoDir = fixture.repoDir
headSha = fixture.headSha

after(() => {
  rmSync(repoDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

describe('buildRepoMap: importance ranking', () => {
  test('ranks the widely-referenced core.ts strictly above the unreferenced orphan.ts', async () => {
    const map = await buildRepoMap(repoDir, headSha)

    const coreEntry = map.entries.find((e) => e.path === 'core.ts')
    const orphanEntry = map.entries.find((e) => e.path === 'orphan.ts')
    assert.ok(coreEntry, 'core.ts should be present in the ranked map')
    assert.ok(orphanEntry, 'orphan.ts should be present in the ranked map')

    assert.ok(
      coreEntry!.score > orphanEntry!.score,
      `expected core.ts score (${coreEntry!.score}) > orphan.ts score (${orphanEntry!.score})`
    )

    // core.ts is referenced by 4 consumers, each mentioning CoreWidget twice
    // (import + `new CoreWidget()`) and helperFn twice (import + call) = 4 * 2 * 2 = 16.
    assert.equal(coreEntry!.score, 16 + 2 * 0.01)
    // orphan.ts's LonelyThing is never referenced elsewhere -> pure def-count tie-breaker.
    assert.equal(orphanEntry!.score, 0 + 1 * 0.01)

    const coreRank = map.entries.findIndex((e) => e.path === 'core.ts')
    const orphanRank = map.entries.findIndex((e) => e.path === 'orphan.ts')
    assert.ok(coreRank < orphanRank, 'core.ts must be ranked ahead of orphan.ts')
    assert.equal(coreRank, 0, 'core.ts should be the top-ranked file in this fixture')
  })

  test('extracts symbols with correct kind, name, and 1-based line numbers', async () => {
    const map = await buildRepoMap(repoDir, headSha)
    const coreEntry = map.entries.find((e) => e.path === 'core.ts')!

    const cls = coreEntry.symbols.find((s) => s.name === 'CoreWidget')
    const fn = coreEntry.symbols.find((s) => s.name === 'helperFn')
    assert.ok(cls, 'expected CoreWidget symbol')
    assert.ok(fn, 'expected helperFn symbol')
    assert.equal(cls!.kind, 'class')
    assert.equal(cls!.line, 1) // "export class CoreWidget {" is line 1
    assert.equal(fn!.kind, 'function')
    assert.equal(fn!.line, 5) // "export function helperFn(x: number): number {" is line 5
  })

  test('excludes vendor/build directories (node_modules) from the scan', async () => {
    const map = await buildRepoMap(repoDir, headSha)
    const vendored = map.entries.find((e) => e.path.includes('node_modules'))
    assert.equal(vendored, undefined, 'node_modules files must never be scanned')
    assert.ok(map.scanned <= map.totalFiles)
  })

  test('totalFiles/scanned counts reflect the fixture (6 code files outside node_modules)', async () => {
    const map = await buildRepoMap(repoDir, headSha)
    // core.ts + 4 consumers + orphan.ts = 6
    assert.equal(map.totalFiles, 6)
    assert.equal(map.scanned, 6)
  })
})

// ---------------------------------------------------------------------------
// truncated flag
// ---------------------------------------------------------------------------

describe('buildRepoMap: truncation signalling', () => {
  test('truncated is false when maxFiles comfortably covers the repo', async () => {
    const map = await buildRepoMap(repoDir, headSha, { maxFiles: 1500 })
    assert.equal(map.truncated, false)
    assert.equal(map.scanned, map.totalFiles)
  })

  test('truncated is true when maxFiles is set below the actual file count', async () => {
    const map = await buildRepoMap(repoDir, headSha, { maxFiles: 3 })
    assert.equal(map.truncated, true)
    assert.equal(map.scanned, 3)
    assert.equal(map.totalFiles, 6)
    assert.ok(map.scanned < map.totalFiles)
  })
})

// ---------------------------------------------------------------------------
// focusPaths
// ---------------------------------------------------------------------------

describe('buildRepoMap: focusPaths boosting', () => {
  test('focusPaths pushes a focused (otherwise low-scoring) file to the very top', async () => {
    const withoutFocus = await buildRepoMap(repoDir, headSha)
    const orphanRankWithoutFocus = withoutFocus.entries.findIndex((e) => e.path === 'orphan.ts')
    assert.ok(orphanRankWithoutFocus > 0, 'orphan.ts should not be first without focus')

    const withFocus = await buildRepoMap(repoDir, headSha, { focusPaths: ['orphan.ts'] })
    assert.equal(withFocus.entries[0].path, 'orphan.ts', 'focused file should rank first')

    // Globally-important files are still present after the focused file.
    const coreRankWithFocus = withFocus.entries.findIndex((e) => e.path === 'core.ts')
    assert.ok(coreRankWithFocus > 0, 'core.ts should still appear, after the focused file')
  })
})

// ---------------------------------------------------------------------------
// topN
// ---------------------------------------------------------------------------

describe('buildRepoMap: topN limiting', () => {
  test('topN caps the number of ranked entries returned', async () => {
    const map = await buildRepoMap(repoDir, headSha, { topN: 2 })
    assert.equal(map.entries.length, 2)
    // Still reports the true totals, independent of the topN slice.
    assert.equal(map.totalFiles, 6)
    assert.equal(map.scanned, 6)
  })
})

// ---------------------------------------------------------------------------
// formatRepoMap
// ---------------------------------------------------------------------------

describe('formatRepoMap', () => {
  test('respects maxChars and includes a truncation marker when it clips', async () => {
    const map = await buildRepoMap(repoDir, headSha)
    const text = formatRepoMap(map, { maxChars: 80 })
    assert.ok(text.length <= 80 + 1, `expected output to respect maxChars, got length ${text.length}`)
    assert.ok(text.includes('truncated'), 'expected a truncation marker in clipped output')
  })

  test('does not include a stray truncation marker when everything fits', async () => {
    const map = await buildRepoMap(repoDir, headSha, { topN: 1 })
    const text = formatRepoMap(map, { maxChars: 5000 })
    assert.ok(!text.includes('… (truncated)'), 'should not falsely claim truncation when content fit')
  })

  test('includes file paths and symbol names in the rendered text', async () => {
    const map = await buildRepoMap(repoDir, headSha)
    const text = formatRepoMap(map)
    assert.ok(text.includes('core.ts'))
    assert.ok(text.includes('CoreWidget'))
  })
})
