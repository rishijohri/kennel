import { spawn } from 'node:child_process'
import { existsSync, lstatSync, promises as fs, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import picomatch from 'picomatch'
import type { Permissions } from '@shared/types'
import { webSearch } from '../services/websearch'
import { callMcpTool } from '../services/mcp'
import { outlineLiveFile } from '../services/repo-map'
import { porcelainStatus, revertPath } from '../services/git'

export interface ToolDef {
  name: string
  description: string
  /** JSON Schema for the tool input. */
  schema: Record<string, unknown>
}

export interface ToolContext {
  cwd: string
  permissions: Permissions
  signal: AbortSignal
  /** Stream shell output (and similar) to the renderer. */
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void
  /**
   * Extra absolute roots that may be READ / searched / executed but live outside
   * cwd (e.g. a Park run's read-only frozen codebase mounted under the workspace).
   */
  allowRoots?: string[]
  /** Absolute roots where writes are rejected (read-only mounts like the codebase). */
  readonlyRoots?: string[]
  /**
   * Root the focused-task globs (writeGlobs/denyGlobs) are relative to — the
   * project root. Defaults to cwd when unset. Used to compute the repo-relative
   * path of a write target even when cwd is a narrowed sub-directory.
   */
  scopeRoot?: string
  /**
   * Absolute directory `search_code` recursively walks (the task's workdir
   * subtree). Defaults to cwd. Narrows a small model's SEARCH surface without
   * restricting explicit read_file/list_dir (it may still LOOK anywhere).
   */
  searchRoot?: string
  /**
   * Focused-task write allow-list: when set, a write/edit is rejected unless its
   * repo-relative path matches one of these globs. Empty/undefined = no allow-gate.
   */
  writeGlobs?: string[]
  /** Focused-task deny-list: a write/edit whose path matches any of these is
   *  rejected (wins over writeGlobs). The task's explicit out-of-scope paths. */
  denyGlobs?: string[]
  /** Extra environment variables for run_bash (merged over process.env). */
  env?: Record<string, string>
}

export interface ToolResult {
  ok: boolean
  content: string
}

const CORE_MEMORY_HINT = 'KENNEL.md or the .kennel/ directory'

// Read/search sizing: keep any single tool result well under a small local
// model's context window (~8k tokens ≈ 32k chars), so one call can't blow the
// budget. The model pages through large files with offset/limit instead.
const READ_DEFAULT_LIMIT = 400
const READ_MAX_LIMIT = 2000
const READ_MAX_CHARS = 24_000
const SEARCH_DEFAULT_MAX = 60
const SEARCH_HARD_MAX = 200
// Full shell output is streamed to the persisted activity log; the copy returned
// to the model is a bounded tail so a noisy build/test run can't flood the window.
const BASH_MODEL_TAIL = 12_000

/** Test against a NORMALIZED, cwd-relative path (never the raw model input). */
function isCoreMemory(relFromCwd: string): boolean {
  const p = relFromCwd.split('\\').join('/')
  return p === 'KENNEL.md' || p === '.kennel' || p.startsWith('.kennel/')
}

/** The cwd-relative, normalized form of an absolute path (POSIX separators). */
function relInside(cwd: string, abs: string): string {
  return relative(cwd, abs).split('\\').join('/')
}

/** True if `abs` is `root` or strictly contained within it. */
function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * Where a WRITE to `abs` actually lands. fs.writeFile follows symlinks — a
 * final-component link (even a BROKEN one: writing creates its target) and any
 * symlinked ancestor directory both redirect the write — so the write gate must
 * judge the dereferenced path, not the textual one. Not-yet-existing tail
 * segments are re-appended textually. Depth-capped against link cycles.
 */
function derefWriteTarget(abs: string, depth = 0): string {
  if (depth < 8) {
    try {
      if (lstatSync(abs).isSymbolicLink()) {
        return derefWriteTarget(resolve(dirname(abs), readlinkSync(abs)), depth + 1)
      }
    } catch {
      // Nothing exists at abs itself — fall through to ancestor dereferencing.
    }
  }
  let cur = dirname(abs)
  const tail = [basename(abs)]
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return join(realpathSync(cur), ...tail)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.unshift(basename(cur))
      cur = parent
    }
  }
}

/** Walk up to the nearest existing ancestor so we can realpath a not-yet-created file. */
function nearestExisting(p: string): string {
  let cur = p
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return realpathSync(cur)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return cur
      cur = parent
    }
  }
}

/**
 * Models frequently prepend the project folder name to a path
 * (e.g. "myrepo/src/x.ts" instead of "src/x.ts"). Strip a leading
 * project-basename segment so those calls resolve correctly.
 */
function normalizeRelInput(cwd: string, p: string): string {
  let s = p.trim().split('\\').join('/').replace(/^\.\//, '')
  const base = basename(cwd)
  while (base && (s === base || s.startsWith(base + '/'))) {
    s = s === base ? '' : s.slice(base.length + 1)
  }
  return s || '.'
}

/**
 * Resolve a user-supplied path inside cwd, rejecting traversal escapes AND
 * symlink escapes. Tolerates a leading project-folder prefix the model often
 * prepends, but only strips it when the literal path doesn't already exist —
 * so a genuine subdir that shares the project's name is never mis-stripped.
 *
 * `allowRoots` are additional absolute roots the path may legitimately resolve
 * into (e.g. a workflow's read-only codebase mounted under the workspace via a
 * symlink). The path is accepted if it stays within cwd OR any allow-root, both
 * textually and after symlink resolution.
 */
function safeResolve(cwd: string, p: string, allowRoots: string[] = []): string {
  const raw = p.trim()
  const candidates: string[] = []
  if (isAbsolute(raw)) {
    candidates.push(raw)
  } else {
    const cleaned = raw.split('\\').join('/').replace(/^\.\//, '') || '.'
    candidates.push(resolve(cwd, cleaned))
    const strippedAbs = resolve(cwd, normalizeRelInput(cwd, raw))
    if (strippedAbs !== candidates[0]) candidates.push(strippedAbs)
  }
  // Prefer an existing target; for new files prefer one whose parent dir exists.
  const abs =
    candidates.find((c) => existsSync(c)) ??
    candidates.find((c) => existsSync(dirname(c))) ??
    candidates[0]

  const roots = [cwd, ...allowRoots]
  if (!roots.some((r) => isInside(r, abs))) {
    throw new Error(`Path "${p}" is outside the allowed roots and is not allowed.`)
  }
  // Defend against symlinks that escape every allowed root after normalization.
  try {
    const realRoots = roots.map(realpathOrSelf)
    const realAbs = nearestExisting(abs)
    if (!realRoots.some((r) => isInside(r, realAbs))) {
      throw new Error(`Path "${p}" resolves outside the allowed roots and is not allowed.`)
    }
  } catch (err: any) {
    if (err?.message?.includes('allowed roots')) throw err
    // realpath failed for benign reasons (e.g. nothing exists yet) — the
    // textual check above already passed, so allow.
  }
  return abs
}

// ── Tool catalogue (gated by permissions) ───────────────────────────────────

const readFileTool: ToolDef = {
  name: 'read_file',
  description:
    'Read a file in the project as UTF-8 text, returned with line numbers. By default returns the first ' +
    `${READ_DEFAULT_LIMIT} lines; use offset+limit to page through a large file so you only pull in what you need. ` +
    'Use outline_file first to find the line ranges worth reading.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to the project root.' },
      offset: {
        type: 'integer',
        description: '1-based line number to start from (default 1).'
      },
      limit: {
        type: 'integer',
        description: `Maximum number of lines to return (default ${READ_DEFAULT_LIMIT}, max ${READ_MAX_LIMIT}).`
      }
    },
    required: ['path']
  }
}

const outlineFileTool: ToolDef = {
  name: 'outline_file',
  description:
    "Show a file's top-level declarations (functions, classes, types) with their line numbers, without reading the whole file. " +
    'Use this to understand a large file cheaply and pick exact line ranges to read_file.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to the project root.' }
    },
    required: ['path']
  }
}

const listDirTool: ToolDef = {
  name: 'list_dir',
  description: 'List the entries (files and folders) of a directory in the project.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory path relative to root. Use "." for root.' }
    },
    required: ['path']
  }
}

const searchTool: ToolDef = {
  name: 'search_code',
  description:
    'Search the project for a substring or regular expression. Returns matching files and line numbers. ' +
    'Narrow with `path` (a sub-directory) to drill down on a large repo, and cap noise with `max_results`.',
  schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Substring or regex to search for.' },
      regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
      path: {
        type: 'string',
        description: 'Restrict the search to this sub-directory (relative to root). Omit to search everywhere in scope.'
      },
      max_results: {
        type: 'integer',
        description: `Maximum matches to return (default ${SEARCH_DEFAULT_MAX}, max ${SEARCH_HARD_MAX}).`
      }
    },
    required: ['query']
  }
}

const writeFileTool: ToolDef = {
  name: 'write_file',
  description:
    'Create a new file or completely overwrite an existing one with the given contents. Parent directories are created automatically.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to the project root.' },
      content: { type: 'string', description: 'The full file contents to write.' }
    },
    required: ['path', 'content']
  }
}

const editFileTool: ToolDef = {
  name: 'edit_file',
  description:
    'Replace an exact substring in a file with new text. The old_string must appear exactly once. Prefer this for targeted edits.',
  schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path relative to the project root.' },
      old_string: { type: 'string', description: 'Exact text to replace (must be unique).' },
      new_string: { type: 'string', description: 'Replacement text.' }
    },
    required: ['path', 'old_string', 'new_string']
  }
}

const bashTool: ToolDef = {
  name: 'run_bash',
  description:
    'Run a shell command in the project root and return its combined stdout/stderr and exit code. Use for builds, tests, installs, git, etc.',
  schema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to execute.' }
    },
    required: ['command']
  }
}

const webSearchTool: ToolDef = {
  name: 'web_search',
  description:
    'Search the public web and return the top results (title, URL, snippet). Use this to find current information, documentation, or references beyond the codebase.',
  schema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'The search query.' } },
    required: ['query']
  }
}

export function buildToolset(perms: Permissions): ToolDef[] {
  const tools: ToolDef[] = [readFileTool, outlineFileTool, listDirTool, searchTool]
  if (perms.canEditFiles) tools.push(writeFileTool, editFileTool)
  if (perms.canRunBash) tools.push(bashTool)
  if (perms.canSearchWeb) tools.push(webSearchTool)
  // MCP tools are async to gather (they require connecting to servers); the run
  // setup appends them via getMcpToolDefs() when perms.canUseMcp is set.
  return tools
}

// ── Executor ────────────────────────────────────────────────────────────────

export async function executeTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext
): Promise<ToolResult> {
  const input = (rawInput ?? {}) as Record<string, any>
  try {
    switch (name) {
      case 'read_file':
        return await doRead(ctx, String(input.path ?? ''), toInt(input.offset), toInt(input.limit))
      case 'outline_file':
        return await doOutline(ctx, String(input.path ?? ''))
      case 'list_dir':
        return await doList(ctx, String(input.path ?? '.'))
      case 'search_code': {
        // Search walks the task's workdir subtree when set (so a small model
        // isn't flooded with whole-repo matches), but reports repo-relative paths.
        // An explicit `path` narrows further to a sub-directory the model chose.
        const base = ctx.searchRoot ?? ctx.cwd
        const walkRoot = input.path ? safeResolve(base, String(input.path), ctx.allowRoots) : base
        return await doSearch(walkRoot, ctx.cwd, String(input.query ?? ''), Boolean(input.regex), toInt(input.max_results))
      }
      case 'write_file':
        return await doWrite(ctx, String(input.path ?? ''), String(input.content ?? ''))
      case 'edit_file':
        return await doEdit(
          ctx,
          String(input.path ?? ''),
          String(input.old_string ?? ''),
          String(input.new_string ?? '')
        )
      case 'run_bash':
        return await doBash(ctx, String(input.command ?? ''))
      case 'web_search':
        return await doWebSearch(ctx, String(input.query ?? ''))
      default:
        // Tools from MCP servers are namespaced mcp__<server>__<tool>.
        if (name.startsWith('mcp__')) {
          if (!ctx.permissions.canUseMcp) {
            throw new Error('This persona does not have permission to use MCP tools.')
          }
          return await callMcpTool(name, rawInput)
        }
        return { ok: false, content: `Unknown tool: ${name}` }
    }
  } catch (err: any) {
    return { ok: false, content: `Error: ${err?.message ?? String(err)}` }
  }
}

async function doWebSearch(ctx: ToolContext, query: string): Promise<ToolResult> {
  if (!ctx.permissions.canSearchWeb) {
    throw new Error('This persona does not have permission to search the web.')
  }
  if (!query.trim()) return { ok: false, content: 'Empty query.' }
  const results = await webSearch(query.trim(), 8, ctx.signal)
  if (results.length === 0) return { ok: true, content: `No results for "${query}".` }
  const text = results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
    .join('\n\n')
  return { ok: true, content: text }
}

/** Coerce a tool-supplied number (models send strings/floats); undefined if absent. */
function toInt(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? n : undefined
}

async function doRead(
  ctx: ToolContext,
  path: string,
  offset: number | undefined,
  limit: number | undefined
): Promise<ToolResult> {
  const abs = safeResolve(ctx.cwd, path, ctx.allowRoots)
  const buf = await fs.readFile(abs)
  const text = buf.toString('utf8')
  const allLines = text.split('\n')
  const total = allLines.length

  const start = Math.max(1, offset ?? 1)
  const count = Math.min(READ_MAX_LIMIT, Math.max(1, limit ?? READ_DEFAULT_LIMIT))
  const startIdx = start - 1
  if (startIdx >= total) {
    return {
      ok: false,
      content: `Offset ${start} is past end of file (${total} lines). Use offset 1..${total}.`
    }
  }
  const endIdx = Math.min(total, startIdx + count)

  let body = allLines
    .slice(startIdx, endIdx)
    .map((l, i) => `${startIdx + i + 1}\t${l}`)
    .join('\n')
  // A pathological single mega-line (minified bundle) can still exceed the char
  // budget even at one line — clip it so the window is never blown.
  let charClipped = false
  if (body.length > READ_MAX_CHARS) {
    body = body.slice(0, READ_MAX_CHARS)
    charClipped = true
  }

  const shownEnd = endIdx
  const more = shownEnd < total
  const header = `${path} — lines ${start}-${shownEnd} of ${total}`
  const footer = more
    ? `\n…[${total - shownEnd} more lines — read again with offset ${shownEnd + 1}]`
    : ''
  const clipNote = charClipped ? '\n…[line clipped: exceeded per-read character limit]' : ''
  return { ok: true, content: `${header}\n${body}${clipNote}${footer}` }
}

async function doOutline(ctx: ToolContext, path: string): Promise<ToolResult> {
  const abs = safeResolve(ctx.cwd, path, ctx.allowRoots)
  const o = await outlineLiveFile(abs, path)
  if (o.missing) return { ok: false, content: `Can't read "${path}" (not found or is a directory).` }
  const kb = o.bytes >= 1024 ? `${(o.bytes / 1024).toFixed(0)}KB` : `${o.bytes}B`
  if (o.symbols.length === 0) {
    const why = o.recognized
      ? 'no top-level declarations found'
      : `no outliner for .${o.lang} — read it directly`
    return { ok: true, content: `${path} — ${o.lines} lines, ${kb} (${why})` }
  }
  const body = o.symbols.map((s) => `  ${s.line}: ${s.kind ? s.kind + ' ' : ''}${s.name}`).join('\n')
  return {
    ok: true,
    content: `${path} — ${o.lines} lines, ${kb}\n${body}${o.truncated ? '\n  …(truncated)' : ''}`
  }
}

async function doList(ctx: ToolContext, path: string): Promise<ToolResult> {
  const abs = safeResolve(ctx.cwd, path, ctx.allowRoots)
  const entries = await fs.readdir(abs, { withFileTypes: true })
  const lines = entries
    .filter((e) => e.name !== '.git')
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
  return { ok: true, content: lines.join('\n') || '(empty)' }
}

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'out', 'build', 'release', '.next'])

async function doSearch(
  walkRoot: string,
  baseRel: string,
  query: string,
  useRegex: boolean,
  maxRequested?: number
): Promise<ToolResult> {
  if (!query) return { ok: false, content: 'Empty query.' }
  const matcher = useRegex
    ? new RegExp(query, 'i')
    : { test: (s: string) => s.toLowerCase().includes(query.toLowerCase()) }
  const results: string[] = []
  const maxResults = Math.min(SEARCH_HARD_MAX, Math.max(1, maxRequested ?? SEARCH_DEFAULT_MAX))

  async function walk(dir: string): Promise<void> {
    if (results.length >= maxResults) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (results.length >= maxResults) return
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue
        await walk(join(dir, e.name))
      } else if (e.isFile()) {
        const full = join(dir, e.name)
        let content: string
        try {
          const buf = await fs.readFile(full)
          if (buf.includes(0)) continue // skip binary
          content = buf.toString('utf8')
        } catch {
          continue
        }
        const lines = content.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (matcher.test(lines[i])) {
            results.push(`${relative(baseRel, full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
            if (results.length >= maxResults) break
          }
        }
      }
    }
  }

  await walk(walkRoot)
  if (!results.length) return { ok: true, content: `No matches for "${query}".` }
  const truncated = results.length >= maxResults
  const note = truncated ? `\n…[stopped at ${maxResults} matches — narrow with \`path\` or a tighter query]` : ''
  return { ok: true, content: results.join('\n') + note }
}

/** Enforce edit + core-memory + read-only-mount rules on a resolved absolute path. */
function guardWrite(ctx: ToolContext, abs: string): void {
  if (!ctx.permissions.canEditFiles) {
    throw new Error('This persona does not have permission to edit files.')
  }
  // Read-only mounts (e.g. a workflow's frozen codebase) can't be written.
  if (ctx.readonlyRoots?.length) {
    const real = nearestExisting(abs)
    if (ctx.readonlyRoots.some((r) => isInside(realpathOrSelf(r), real))) {
      throw new Error(
        'The codebase is read-only in a workflow — write created files to the workspace instead.'
      )
    }
  }
  // Every write-path rule below is checked against BOTH the textual path and
  // the dereferenced write target — an in-scope symlink pointing at a guarded
  // file must not defeat the gate (the write lands at the target).
  const real = derefWriteTarget(abs)
  const relCwd = relInside(ctx.cwd, abs)
  const realRelCwd = relInside(realpathOrSelf(ctx.cwd), real)
  if (
    (isCoreMemory(relCwd) || (realRelCwd !== relCwd && isCoreMemory(realRelCwd))) &&
    !ctx.permissions.canEditCoreMemory
  ) {
    throw new Error(
      `Editing core memory (${CORE_MEMORY_HINT}) is not permitted for this persona.`
    )
  }
  // Focused-task file scope: writes are confined to the task's declared paths so a
  // small model physically can't wander outside its assignment. Computed against
  // the project root (scopeRoot) so it holds even when cwd is a narrowed subdir.
  if (ctx.denyGlobs?.length || ctx.writeGlobs?.length) {
    const rel = relInside(ctx.scopeRoot ?? ctx.cwd, abs)
    const violation = scopeViolation(rel, ctx.writeGlobs, ctx.denyGlobs)
    if (violation === 'deny') {
      throw new Error(
        `"${rel}" is out of scope for this task (it must not be modified). If you genuinely need it, report it as blocked so the task can be re-scoped.`
      )
    }
    if (violation === 'not-in-scope') {
      throw new Error(
        `"${rel}" is outside this task's files-in-scope (${ctx.writeGlobs!.join(', ')}). Edit only the files in scope, or report it as blocked so the task can be re-scoped.`
      )
    }
    // The same verdicts for where the write REALLY lands. relReal === rel for a
    // plain file (both sides realpath-normalized), so this only bites symlinks.
    const relReal = relInside(realpathOrSelf(ctx.scopeRoot ?? ctx.cwd), real)
    if (relReal !== rel && scopeViolation(relReal, ctx.writeGlobs, ctx.denyGlobs)) {
      throw new Error(
        `"${rel}" is a link to "${relReal}", which is out of scope for this task. Edit only the files in scope, or report it as blocked so the task can be re-scoped.`
      )
    }
  }
}

/**
 * The single definition of the focused-task write gate, shared by the file tools
 * and by run_bash's post-command enforcement so a shell command cannot slip past
 * the same boundary the file tools enforce. Returns why a repo-relative path is
 * out of scope, or null if it is allowed.
 *
 * dot:true so globs cover dotfiles/dot-dirs (.env, .github/**, .kennel/…) — exactly
 * the high-value files a deny-list must catch and an in-scope dir must permit.
 * nocase:true so a denied path can't be reached via a case variant on macOS's
 * case-insensitive filesystem.
 */
function scopeViolation(
  rel: string,
  writeGlobs: string[] | undefined,
  denyGlobs: string[] | undefined
): 'deny' | 'not-in-scope' | null {
  const opts = { dot: true, nocase: true }
  if (denyGlobs?.length && picomatch.isMatch(rel, denyGlobs, opts)) return 'deny'
  if (writeGlobs?.length && !picomatch.isMatch(rel, writeGlobs, opts)) return 'not-in-scope'
  return null
}

/**
 * After a shell command, undo any working-tree change that falls outside the
 * focused task's write scope — so run_bash cannot be used to defeat the file-scope
 * gate (`echo x > out-of-scope.ts`, `sed -i`, `git checkout`, etc.). Ignored build
 * artifacts never appear in `git status`, so builds/tests are unaffected. Returns
 * the repo-relative paths that were reverted (empty = the command stayed in scope).
 * Only meaningful when a scope is set AND scopeRoot is the git project root.
 */
async function enforceBashScope(ctx: ToolContext): Promise<string[]> {
  if (!ctx.writeGlobs?.length && !ctx.denyGlobs?.length) return []
  const root = ctx.scopeRoot ?? ctx.cwd
  const changes = await porcelainStatus(root)
  const reverted: string[] = []
  const seen = new Set<string>()
  for (const c of changes) {
    const rel = c.path.split('\\').join('/')
    // A single path can appear in more than one status record (e.g. `git rm
    // --cached` reports a staged deletion AND an untracked entry for it); revert
    // it once so a later record can't undo the first record's restore.
    if (seen.has(c.path)) continue
    const denied =
      (isCoreMemory(rel) && !ctx.permissions.canEditCoreMemory) ||
      Boolean(scopeViolation(rel, ctx.writeGlobs, ctx.denyGlobs))
    if (!denied) continue
    seen.add(c.path)
    await revertPath(root, c.path, c.untracked)
    reverted.push(rel)
  }
  return reverted
}

async function doWrite(ctx: ToolContext, path: string, content: string): Promise<ToolResult> {
  const abs = safeResolve(ctx.cwd, path, ctx.allowRoots)
  guardWrite(ctx, abs)
  await fs.mkdir(resolve(abs, '..'), { recursive: true })
  await fs.writeFile(abs, content, 'utf8')
  return { ok: true, content: `Wrote ${content.length} bytes to ${path}.` }
}

async function doEdit(
  ctx: ToolContext,
  path: string,
  oldStr: string,
  newStr: string
): Promise<ToolResult> {
  const abs = safeResolve(ctx.cwd, path, ctx.allowRoots)
  guardWrite(ctx, abs)
  const original = await fs.readFile(abs, 'utf8')
  const occurrences = original.split(oldStr).length - 1
  if (occurrences === 0) {
    return { ok: false, content: `old_string not found in ${path}.` }
  }
  if (occurrences > 1) {
    return {
      ok: false,
      content: `old_string appears ${occurrences} times in ${path}; it must be unique. Add more surrounding context.`
    }
  }
  const updated = original.replace(oldStr, newStr)
  await fs.writeFile(abs, updated, 'utf8')
  return { ok: true, content: `Edited ${path}.` }
}

async function doBash(ctx: ToolContext, command: string): Promise<ToolResult> {
  if (!ctx.permissions.canRunBash) {
    throw new Error('This persona does not have permission to run shell commands.')
  }
  if (!command.trim()) return { ok: false, content: 'Empty command.' }

  return new Promise<ToolResult>((resolveP, rejectP) => {
    const child = spawn(command, {
      cwd: ctx.cwd,
      shell: true,
      signal: ctx.signal,
      env: ctx.env ? { ...process.env, ...ctx.env } : process.env
    })
    let out = ''
    const cap = (text: string) => {
      out += text
      if (out.length > 40_000) out = out.slice(-40_000)
    }
    child.stdout.on('data', (d) => {
      const t = d.toString()
      cap(t)
      ctx.onOutput?.('stdout', t)
    })
    child.stderr.on('data', (d) => {
      const t = d.toString()
      cap(t)
      ctx.onOutput?.('stderr', t)
    })
    child.on('error', (err) => {
      resolveP({ ok: false, content: `Failed to run: ${err.message}` })
    })
    child.on('close', (code) => {
      const trimmed = out.trim()
      // Return only a bounded tail to the model — the full stream is already in the
      // node's persisted activity log, so nothing is lost from the trace.
      const overflow = trimmed.length > BASH_MODEL_TAIL
      const shown = overflow ? '…[earlier output truncated]\n' + trimmed.slice(-BASH_MODEL_TAIL) : trimmed
      const base = `$ ${command}\n${shown || '(no output)'}\n[exit ${code}]`

      // Enforce the focused-task write gate against anything the command changed on
      // disk, so the shell can't be used to escape the file scope. A genuine git
      // failure here must surface (reject) — we cannot report success while leaving
      // an out-of-scope change in place.
      enforceBashScope(ctx).then(
        (reverted) => {
          if (reverted.length === 0) {
            resolveP({ ok: code === 0, content: base })
            return
          }
          resolveP({
            ok: false,
            content:
              `${base}\n\n[BLOCKED: this command changed files outside the task's write scope, which were reverted: ` +
              `${reverted.join(', ')}. Only modify files in scope, or report the task as blocked to have it re-scoped.]`
          })
        },
        (err) => rejectP(err)
      )
    })
  })
}
