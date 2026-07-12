// ── Read-only codebase navigation for the Walker ────────────────────────────
// The Walker is off-canvas and cannot edit or run anything, but on a large or
// imported codebase it must NAVIGATE structurally to resolve a tiny, accurate
// file scope (focus_paths / workdir) for each spawned persona — instead of
// guessing or making a small model grep a 50k-file tree. These helpers serve
// that, entirely from the git object store at a given node's commit (no checkout,
// no persistent index, no staleness). The result is shown only to the Walker; the
// resolved paths — not this map — flow down into a persona's task.

import { promises as fs } from 'node:fs'
import { grepTree, lsTreeSized, showFileStrict } from './git'

interface SymPattern {
  kind: string
  re: RegExp
  nameGroup: number
  /** When set, the regex captures the KIND here (e.g. class|interface) and the name in nameGroup. */
  kindGroup?: number
}

// Lightweight, best-effort top-level declaration patterns — enough to navigate a
// file (find where things are), not to compile it. Approximate by design.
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

function extOf(p: string): string {
  const base = p.split('/').pop() ?? p
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export interface TreeListing {
  dir: string
  dirs: { name: string; files: number; bytes: number }[]
  files: { name: string; size: number }[]
  totalUnder: number
  truncated: boolean
}

/** An `ls`-style view of one directory at `commit`: immediate sub-directories
 *  (with file counts/sizes, so the Walker can judge where the weight is) and
 *  immediate files. The Walker drills in by calling again with a sub-dir. */
export async function repoTree(projectPath: string, commit: string, subdir = ''): Promise<TreeListing> {
  const norm = subdir.replace(/^[./]+|\/+$/g, '')
  const all = await lsTreeSized(projectPath, commit, norm || undefined)
  const prefix = norm ? `${norm}/` : ''
  const dirs = new Map<string, { files: number; bytes: number }>()
  const files: { name: string; size: number }[] = []
  for (const f of all) {
    if (prefix && !f.path.startsWith(prefix)) continue
    const rest = f.path.slice(prefix.length)
    const slash = rest.indexOf('/')
    if (slash < 0) {
      files.push({ name: rest, size: f.size })
    } else {
      const d = rest.slice(0, slash)
      const cur = dirs.get(d) ?? { files: 0, bytes: 0 }
      cur.files += 1
      cur.bytes += f.size
      dirs.set(d, cur)
    }
  }
  const MAX_FILES = 300
  const sortedFiles = files.sort((a, b) => a.name.localeCompare(b.name))
  return {
    dir: norm || '.',
    dirs: [...dirs.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    files: sortedFiles.slice(0, MAX_FILES),
    totalUnder: all.length,
    truncated: sortedFiles.length > MAX_FILES,
  }
}

export interface GrepResult {
  matches: string[]
  truncated: boolean
}

/** Locate code at `commit`: "path:line:text" matches, capped, long lines clipped. */
export async function repoGrep(
  projectPath: string,
  commit: string,
  query: string,
  opts: { regex?: boolean; ignoreCase?: boolean; max?: number; pathspec?: string } = {}
): Promise<GrepResult> {
  const { matches, truncated } = await grepTree(projectPath, commit, query, {
    ...opts,
    max: opts.max ?? 80,
  })
  return {
    matches: matches.map((m) => (m.length > 240 ? `${m.slice(0, 240)}…` : m)),
    truncated,
  }
}

export interface FileOutline {
  path: string
  lang: string
  bytes: number
  lines: number
  symbols: { kind: string; name: string; line: number }[]
  /** True if we couldn't read the file at this commit. */
  missing: boolean
  /** True if the file was too big / had too many symbols to fully outline. */
  truncated: boolean
  /** True if we have declaration patterns for this language. */
  recognized: boolean
}

/** Extract the top-level declaration outline from a file's CONTENT (best-effort
 *  regex). Shared by the committed-blob and live-working-tree outliners. */
function outlineFromContent(displayPath: string, content: string): FileOutline {
  const lang = extOf(displayPath)
  const pats = SYMBOL_PATTERNS[lang]
  const lines = content ? content.split('\n') : []
  const MAX_LINES = 20_000
  const MAX_SYMS = 300
  const limit = Math.min(lines.length, MAX_LINES)
  const symbols: { kind: string; name: string; line: number }[] = []
  if (pats) {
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
  }
  return {
    path: displayPath,
    lang,
    bytes: Buffer.byteLength(content),
    lines: lines.length,
    symbols,
    missing: false,
    truncated: lines.length > MAX_LINES || symbols.length >= MAX_SYMS,
    recognized: Boolean(pats),
  }
}

/** Top-level declarations of ONE file at `commit` (best-effort regex), so the
 *  Walker can understand a file's shape WITHOUT reading it whole or spawning a
 *  persona. Read from the object store; never touches the working tree. */
export async function fileOutline(
  projectPath: string,
  commit: string,
  relPath: string
): Promise<FileOutline> {
  const lang = extOf(relPath)
  // showFileStrict THROWS when the path is absent at this commit, but returns ''
  // for a genuinely empty (but present) file — so an empty committed file (e.g.
  // __init__.py, .gitkeep) is reported as a valid zero-symbol file, not "missing".
  let content: string
  try {
    content = await showFileStrict(projectPath, commit, relPath)
  } catch {
    return { path: relPath, lang, bytes: 0, lines: 0, symbols: [], missing: true, truncated: false, recognized: Boolean(SYMBOL_PATTERNS[lang]) }
  }
  return outlineFromContent(relPath, content)
}

/** Top-level declarations of ONE file in the LIVE working tree, so a node agent
 *  (which edits the checked-out tree, not a commit) can see a file's shape before
 *  reading it in slices. `absPath` must already be resolved + access-checked by
 *  the caller. `missing` reflects an absent/unreadable file — genuine input
 *  uncertainty — while any other read failure bubbles up. */
export async function outlineLiveFile(absPath: string, displayPath: string): Promise<FileOutline> {
  let content: string
  try {
    content = await fs.readFile(absPath, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'EISDIR') {
      return {
        path: displayPath,
        lang: extOf(displayPath),
        bytes: 0,
        lines: 0,
        symbols: [],
        missing: true,
        truncated: false,
        recognized: Boolean(SYMBOL_PATTERNS[extOf(displayPath)])
      }
    }
    throw err
  }
  return outlineFromContent(displayPath, content)
}
