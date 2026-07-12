// ── Ranked repo map (aider-style importance ranking) ────────────────────────
// The mission this serves: "small local models on very large codebases." On a
// freshly imported repo the orchestrator/worker has NO prior knowledge and no
// embedding model to lean on (laptop-only). Instead of blindly grepping a
// 500k-line tree, it needs a cheap, deterministic, ranked overview of what
// FILES matter — the same core idea as aider's repo map: a file that defines
// symbols referenced by many OTHER files is structurally important (it's load-
// bearing), while a file nobody references is probably peripheral.
//
// This is a FIRST-ORDER approximation, not full PageRank: we do a single pass
// that counts, for every scanned file, how many times ITS defined symbol names
// show up as whole-word matches in every OTHER scanned file's content, and
// credit the defining file once per referencing occurrence. A symbol used by
// 40 files scores far higher than one used by 1. This does not propagate
// importance transitively (a file that is only referenced by an important
// file doesn't inherit extra weight) — that would require iterating to a
// fixed point like real PageRank. We deliberately skip that: it is more code,
// more nondeterminism-risk, and the single-pass count is already a strong,
// fast, fully-testable signal for "which file should a small model look at
// first." Good enough beats slow-and-perfect here.
//
// Everything is read from the git object store at a specific commit via the
// helpers in ./git — no working-tree checkout, no persistent index, no
// staleness, laptop-cheap.

import { listTree, showFile } from './git'

// ── Symbol extraction (self-contained; intentionally NOT shared with
// repo-map.ts's fileOutline — that module doesn't export its patterns, and
// duplicating this small, stable regex table keeps this file independently
// testable and free of any risk of pulling in repo-map's dependency surface). ──

interface SymPattern {
  kind: string
  re: RegExp
  nameGroup: number
  /** When set, the regex captures the KIND here (e.g. class|interface) and the name in nameGroup. */
  kindGroup?: number
}

const JS: SymPattern[] = [
  { kind: 'class', re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/, nameGroup: 1 },
  { kind: 'interface', re: /^\s*(?:export\s+)?interface\s+([A-Za-z0-9_$]+)/, nameGroup: 1 },
  { kind: 'type', re: /^\s*(?:export\s+)?type\s+([A-Za-z0-9_$]+)\s*[=<]/, nameGroup: 1 },
  { kind: 'enum', re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z0-9_$]+)/, nameGroup: 1 },
  { kind: 'function', re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/, nameGroup: 1 },
  { kind: 'const', re: /^\s*(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s+)?(?:function\b|\(|<)/, nameGroup: 1 },
]
const PY: SymPattern[] = [
  { kind: 'class', re: /^\s*class\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
  { kind: 'def', re: /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
]
const GO: SymPattern[] = [
  { kind: 'func', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)/, nameGroup: 1 },
  { kind: 'type', re: /^\s*type\s+([A-Za-z0-9_]+)\s+(?:struct|interface)\b/, nameGroup: 1 },
]
const RS: SymPattern[] = [
  { kind: 'fn', re: /^\s*(?:pub\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
  { kind: 'type', re: /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
]
const JVM: SymPattern[] = [
  {
    kind: '',
    re: /^\s*(?:(?:public|private|protected|internal|open|final|abstract|sealed|static|data|inner)\s+)*\b(class|interface|enum|struct|protocol|object)\s+([A-Za-z0-9_]+)/,
    kindGroup: 1,
    nameGroup: 2,
  },
]
const RB: SymPattern[] = [
  { kind: 'type', re: /^\s*(?:class|module)\s+([A-Za-z0-9_:]+)/, nameGroup: 1 },
  { kind: 'def', re: /^\s*def\s+([A-Za-z0-9_?!]+)/, nameGroup: 1 },
]
const PHP: SymPattern[] = [
  { kind: 'type', re: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait)\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
  { kind: 'function', re: /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
]
const CPP: SymPattern[] = [
  { kind: 'type', re: /^\s*(?:typedef\s+)?(?:class|struct|enum|union)\s+([A-Za-z0-9_]+)/, nameGroup: 1 },
]

const SYMBOL_PATTERNS: Record<string, SymPattern[]> = {
  ts: JS, tsx: JS, js: JS, jsx: JS, mjs: JS, cjs: JS, mts: JS, cts: JS,
  py: PY, pyi: PY,
  go: GO,
  rs: RS,
  java: JVM, kt: JVM, kts: JVM, cs: JVM, swift: JVM, scala: JVM,
  rb: RB,
  php: PHP,
  c: CPP, h: CPP, cc: CPP, cpp: CPP, cxx: CPP, hpp: CPP, hh: CPP,
}

/** Extensions we bother scanning at all — everything else is skipped as "not code"
 *  (genuine unrecognized-language uncertainty, not a bug). */
const CODE_EXTENSIONS = new Set(Object.keys(SYMBOL_PATTERNS))

/** Directories to never descend into: vendored/build output, never source of truth. */
const SKIP_DIR_SEGMENTS = new Set([
  'node_modules', 'dist', 'out', 'build', '.git', 'vendor', 'target',
  '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.cache', 'coverage',
])

const MAX_FILES_DEFAULT = 1500
const TOP_N_DEFAULT = 40
const MAX_CHARS_DEFAULT = 2000
/** A minimum symbol-name length filters out noise words that would produce
 *  spurious cross-file "references" (e.g. a 1-2 char generic type param). */
const MIN_SYMBOL_NAME_LEN = 3
/** Per-file cap for the reference-count scan — enough to see any real module's
 *  imports/usages while bounding the synchronous work a single giant/generated
 *  file can pin the main process with. */
const MAX_REF_SCAN_CHARS = 200_000

function extOf(p: string): string {
  const base = p.split('/').pop() ?? p
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

function isSkippedPath(p: string): boolean {
  const segments = p.split('/')
  // Drop the filename itself; only directory segments matter for the skip-list.
  for (let i = 0; i < segments.length - 1; i++) {
    if (SKIP_DIR_SEGMENTS.has(segments[i])) return true
  }
  return false
}

export interface RepoMapSymbol {
  kind: string
  name: string
  line: number
}

export interface RepoMapEntry {
  path: string
  score: number
  symbols: RepoMapSymbol[]
}

export interface RankedRepoMap {
  entries: RepoMapEntry[]
  totalFiles: number
  scanned: number
  truncated: boolean
}

/** Extract this file's top-level declaration symbols via a best-effort regex
 *  pass. Returns [] for unrecognized languages or files with no declarations —
 *  that is a legitimate "no symbols" outcome, not an error. */
function extractSymbols(path: string, content: string): RepoMapSymbol[] {
  const lang = extOf(path)
  const pats = SYMBOL_PATTERNS[lang]
  if (!pats || !content) return []
  const MAX_LINES = 20_000
  const MAX_SYMS = 300
  const lines = content.split('\n')
  const limit = Math.min(lines.length, MAX_LINES)
  const symbols: RepoMapSymbol[] = []
  for (let i = 0; i < limit && symbols.length < MAX_SYMS; i++) {
    const line = lines[i]
    if (line.length > 400) continue // skip minified mega-lines
    for (const p of pats) {
      const m = p.re.exec(line)
      if (m) {
        const name = m[p.nameGroup]
        const kind = p.kindGroup ? m[p.kindGroup] : p.kind
        if (name) {
          symbols.push({ kind, name, line: i + 1 })
          break
        }
      }
    }
  }
  return symbols
}

/** Escape a symbol name for embedding in a whole-word RegExp. */
function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether `p` sits under any of `focusPaths` (prefix match on path segments). */
function underFocus(p: string, focusPaths: string[]): boolean {
  return focusPaths.some((f) => {
    const norm = f.replace(/^[./]+|\/+$/g, '')
    if (!norm) return false
    return p === norm || p.startsWith(`${norm}/`)
  })
}

/**
 * Build a ranked, importance-ordered map of the repo at `commit` — aider-style:
 * files whose defined symbols are referenced by many OTHER scanned files rank
 * highest. Deterministic, single git-object-store pass, no embeddings, no
 * working-tree checkout. See the file header for the first-order-approximation
 * tradeoff (no PageRank-style transitive propagation).
 */
export async function buildRepoMap(
  projectPath: string,
  commit: string,
  opts: { maxFiles?: number; topN?: number; focusPaths?: string[] } = {}
): Promise<RankedRepoMap> {
  const maxFiles = opts.maxFiles ?? MAX_FILES_DEFAULT
  const topN = opts.topN ?? TOP_N_DEFAULT
  const focusPaths = opts.focusPaths ?? []

  const allPaths = await listTree(projectPath, commit)
  const candidatePaths = allPaths.filter((p) => CODE_EXTENSIONS.has(extOf(p)) && !isSkippedPath(p))

  const totalFiles = candidatePaths.length
  const truncated = totalFiles > maxFiles
  // Deterministic selection when capping: sort first, then slice, so the same
  // commit always yields the same scanned subset regardless of listTree's
  // underlying git ordering guarantees.
  const sorted = [...candidatePaths].sort((a, b) => a.localeCompare(b))
  const scannedPaths = sorted.slice(0, maxFiles)

  // Read contents + extract symbols for every scanned file. A file that can't
  // be read at this commit (showFile degrades to '' rather than throwing —
  // genuine input uncertainty) simply gets zero symbols and empty content;
  // it still participates as a potential referencer of other files' symbols.
  const contents = new Map<string, string>()
  const symbolsByFile = new Map<string, RepoMapSymbol[]>()
  for (const path of scannedPaths) {
    const content = await showFile(projectPath, commit, path)
    contents.set(path, content)
    symbolsByFile.set(path, extractSymbols(path, content))
  }

  // Map symbol name -> defining file(s). A name defined in multiple files is
  // ambiguous; we still credit every definer on a reference (conservative —
  // avoids guessing which one is "the" definer).
  const definers = new Map<string, string[]>()
  for (const [path, syms] of symbolsByFile) {
    for (const s of syms) {
      if (s.name.length < MIN_SYMBOL_NAME_LEN) continue
      const list = definers.get(s.name)
      if (list) list.push(path)
      else definers.set(s.name, [path])
    }
  }

  // Reference-count pass: for every scanned file's content, count occurrences
  // of every OTHER file's defined symbol names; credit each definer file once
  // per occurrence (excluding a file "referencing" its own definition, so a
  // file doesn't just inflate its own score from its own declarations).
  //
  // Counted by tokenizing each file ONCE and looking tokens up in the definers
  // map — NOT by running every defined name's whole-word regex over every file.
  // That O(names × bytes) scan is synchronous CPU work on the Electron main
  // process and froze the whole app on large repos. The rare name a token can't
  // represent (e.g. Ruby's "Foo::Bar") keeps the per-name regex path.
  const refScore = new Map<string, number>()
  for (const path of scannedPaths) refScore.set(path, 0)

  const tokenNames = new Set<string>()
  const oddNames = new Map<string, RegExp>()
  for (const name of definers.keys()) {
    if (/^[A-Za-z0-9_$]+[?!]?$/.test(name)) tokenNames.add(name)
    else oddNames.set(name, new RegExp(`\\b${escapeForRegex(name)}\\b`, 'g'))
  }

  const IDENT_TOKEN = /[A-Za-z0-9_$]+[?!]?/g
  let scannedForRefs = 0
  for (const [referencingPath, content] of contents) {
    if (!content) continue
    const scan = content.length > MAX_REF_SCAN_CHARS ? content.slice(0, MAX_REF_SCAN_CHARS) : content
    const counts = new Map<string, number>()
    for (const m of scan.matchAll(IDENT_TOKEN)) {
      let tok = m[0]
      if (!tokenNames.has(tok)) {
        // "valid?"/"done!" tokens still reference a plain "valid"/"done" name.
        const stripped = /[?!]$/.test(tok) ? tok.slice(0, -1) : null
        if (stripped && tokenNames.has(stripped)) tok = stripped
        else continue
      }
      counts.set(tok, (counts.get(tok) ?? 0) + 1)
    }
    for (const [name, re] of oddNames) {
      re.lastIndex = 0
      const matches = scan.match(re)
      if (matches?.length) counts.set(name, (counts.get(name) ?? 0) + matches.length)
    }
    for (const [name, count] of counts) {
      for (const definerPath of definers.get(name)!) {
        if (definerPath === referencingPath) continue // self-reference doesn't count
        refScore.set(definerPath, (refScore.get(definerPath) ?? 0) + count)
      }
    }
    // Still synchronous CPU work per file — yield periodically so IPC and
    // rendering stay alive while a huge repo is being ranked.
    if (++scannedForRefs % 25 === 0) await new Promise((r) => setImmediate(r))
  }

  // Score = reference count, with a small tie-breaker by number of definitions
  // (a file defining more symbols is marginally more likely to be structural,
  // e.g. a barrel/index file, even before any of them get referenced elsewhere).
  const entries: RepoMapEntry[] = scannedPaths.map((path) => {
    const refs = refScore.get(path) ?? 0
    const defCount = symbolsByFile.get(path)?.length ?? 0
    const score = refs + defCount * 0.01
    return { path, score, symbols: symbolsByFile.get(path) ?? [] }
  })

  entries.sort((a, b) => {
    const aFocus = focusPaths.length > 0 && underFocus(a.path, focusPaths)
    const bFocus = focusPaths.length > 0 && underFocus(b.path, focusPaths)
    if (aFocus !== bFocus) return aFocus ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return a.path.localeCompare(b.path) // deterministic final tie-break
  })

  return {
    entries: entries.slice(0, topN),
    totalFiles,
    scanned: scannedPaths.length,
    truncated,
  }
}

/**
 * Render a RankedRepoMap into a compact text block suitable for injecting into
 * a small model's prompt: one line per file, followed by a few of its top
 * symbols, hard-capped by `maxChars` with a trailing truncation marker.
 */
export function formatRepoMap(map: RankedRepoMap, opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? MAX_CHARS_DEFAULT
  const SYMBOLS_PER_FILE = 5

  const header = `repo map: ${map.scanned}/${map.totalFiles} files scanned${map.truncated ? ' (truncated)' : ''}\n`
  let out = header
  const TRUNC_MARKER = '\n… (truncated)'

  for (const entry of map.entries) {
    const symPreview = entry.symbols
      .slice(0, SYMBOLS_PER_FILE)
      .map((s) => (s.kind ? `${s.kind} ${s.name}` : s.name))
      .join(', ')
    const extra = entry.symbols.length > SYMBOLS_PER_FILE ? `, +${entry.symbols.length - SYMBOLS_PER_FILE} more` : ''
    const line = symPreview
      ? `${entry.path} (${entry.score.toFixed(2)}): ${symPreview}${extra}\n`
      : `${entry.path} (${entry.score.toFixed(2)})\n`

    if (out.length + line.length > maxChars - TRUNC_MARKER.length) {
      out += TRUNC_MARKER
      return out
    }
    out += line
  }
  return out
}
