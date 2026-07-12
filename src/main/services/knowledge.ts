// ── Kennel Knowledge: a derived, gitignored index over the codebase ──────────
//
// Knowledge is a REBUILDABLE cache, never a source of truth — git is ground
// truth and any claim here can be re-derived from it. It lives in `.kennel/`,
// which is added to `.git/info/exclude` (NOT the versioned `.gitignore`) so it is
// ignored at EVERY commit — including an imported repo's historical commits that
// predate the entry — and therefore survives `git clean -fd` when the user
// time-travels across canvas nodes.
//
// It deliberately stores only what live git navigation can't give on its own:
//   • an AREA MAP (cheap dir scan — O(directories), never O(files)),
//   • COMMIT ANNOTATIONS ("what commit X changed and why", from node digests),
//   • per-file NOTES that accrue as Kennel works.
// Raw structure / grep / symbols stay live via the Phase-2 nav tools, so this
// never re-indexes the whole tree and can't grow unbounded.

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import type {
  KnowledgeArea,
  KnowledgeAreaDetail,
  KnowledgeCommit,
  KnowledgeFile,
  KnowledgeFileStatus,
  KnowledgeMap,
  KnowledgePhase,
  KnowledgeSearchHit,
  KnowledgeSearchResult,
  KnowledgeStatus,
  NodeDigest,
  NodeKnowledge,
  Project
} from '@shared/types'
import { currentHead, ensureKennelExcluded, lsTreeSized, nameStatus, type NameStatusEntry } from './git'
import { sendKnowledgeProgress, sendState } from './broadcast'
import { store } from './store'

const SCHEMA_VERSION = 1

// Directory names that are containers of sub-areas (so "src/main" / "packages/api"
// become areas rather than lumping all of "src" together).
const CONTAINER_DIRS = new Set([
  'src', 'packages', 'apps', 'lib', 'libs', 'services', 'modules', 'cmd',
  'internal', 'pkg', 'components', 'crates'
])
const MAX_AREA_FILES = 200
const MAX_FILE_NOTES = 12
const MAX_RECENT_COMMITS = 25
const MAX_SEARCH_HITS = 40
/** Files persisted per commit annotation (a huge-diff node can't bloat the index). */
const MAX_COMMIT_FILES = 100
/** Bounded newest-first index that ALL bulk commit reads use (so a long-lived
 *  project never loads every per-sha shard into memory). */
const MAX_RECENT_INDEX = 500
/** Hard cap on entries kept in one area's files shard (oldest evicted on write). */
const MAX_SHARD_FILES = 400

// ── on-disk layout ───────────────────────────────────────────────────────────

function kdir(projectPath: string): string {
  return join(projectPath, '.kennel', 'knowledge')
}
const metaPath = (p: string) => join(kdir(p), 'meta.json')
const areasPath = (p: string) => join(kdir(p), 'areas.json')
const indexPath = (p: string) => join(kdir(p), 'index.md')
const commitPath = (p: string, sha: string) => join(kdir(p), 'commits', `${sha}.json`)
/** Bounded newest-first commit index (all bulk reads use this, not the per-sha shards). */
const recentPath = (p: string) => join(kdir(p), 'commits', '_recent.json')
const filesShardPath = (p: string, areaKey: string) =>
  join(kdir(p), 'files', `${areaSlug(areaKey)}.json`)

interface KnowledgeMeta {
  schemaVersion: number
  rootCommit: string | null
  /** Most-recent commit the index has caught up to. */
  lastSeenCommit: string | null
  areas: number
  commitsAnnotated: number
  filesLearned: number
  languages: Record<string, number>
  areasBuiltAt: number
  updatedAt: number
}

// ── small IO helpers (atomic writes, tolerant reads) ─────────────────────────

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

function areaSlug(areaKey: string): string {
  return areaKey.replace(/[^A-Za-z0-9._-]+/g, '_') || 'root'
}

function extOf(p: string): string {
  const base = p.split('/').pop() ?? p
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Which area a repo-relative path belongs to (matches the area-map grouping). */
export function areaOf(path: string): string {
  const segs = path.split('/').filter(Boolean)
  if (segs.length <= 1) return '(root)'
  if (CONTAINER_DIRS.has(segs[0]) && segs.length > 2) return `${segs[0]}/${segs[1]}`
  return segs[0]
}

// ── per-project serialization (avoid read-modify-write races on shards) ──────

const chains = new Map<string, Promise<unknown>>()
function enqueue<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(projectId) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  chains.set(
    projectId,
    next.catch(() => {})
  )
  return next as Promise<T>
}

// ── in-memory status (source of truth during a session) ──────────────────────

const statuses = new Map<string, KnowledgeStatus>()

function blankStatus(): KnowledgeStatus {
  return {
    phase: 'absent',
    scanned: 0,
    total: 0,
    areas: 0,
    commitsAnnotated: 0,
    filesLearned: 0,
    lastIngestedCommit: null,
    lastError: null,
    updatedAt: Date.now()
  }
}

function statusFromMeta(meta: KnowledgeMeta | null): KnowledgeStatus {
  if (!meta) return blankStatus()
  return {
    phase: 'ready',
    scanned: 0,
    total: 0,
    areas: meta.areas,
    commitsAnnotated: meta.commitsAnnotated,
    filesLearned: meta.filesLearned,
    lastIngestedCommit: meta.lastSeenCommit,
    lastError: null,
    updatedAt: meta.updatedAt
  }
}

/** Push a status delta: keep it in memory, persist to the store, broadcast it. */
function setStatus(project: Project, patch: Partial<KnowledgeStatus>): KnowledgeStatus {
  const cur = statuses.get(project.id) ?? blankStatus()
  const next: KnowledgeStatus = { ...cur, ...patch, updatedAt: Date.now() }
  statuses.set(project.id, next)
  store.patchKnowledgeStatus(project.id, next)
  sendKnowledgeProgress({ projectId: project.id, status: next })
  return next
}

/** The current status for a project (from memory, else recomputed from disk). */
export function knowledgeStatusOf(project: Project): KnowledgeStatus {
  return statuses.get(project.id) ?? statusFromMeta(readJsonSync<KnowledgeMeta>(metaPath(project.path)))
}

function readJsonSync<T>(file: string): T | null {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : null
  } catch {
    return null
  }
}

// ── bootstrap: build the AREA MAP from a commit (deterministic, O(dirs)) ──────

interface AreaAccum {
  fileCount: number
  bytes: number
  languages: Record<string, number>
}

async function buildAreaMap(
  project: Project,
  commit: string
): Promise<{ areas: KnowledgeArea[]; languages: Record<string, number>; fileTotal: number }> {
  const files = await lsTreeSized(project.path, commit)
  const fileTotal = files.length
  const acc = new Map<string, AreaAccum>()
  const languages: Record<string, number> = {}
  setStatus(project, { phase: 'bootstrapping', scanned: 0, total: fileTotal, detail: 'Scanning files…' })

  for (const f of files) {
    // skip the derived cache itself if it somehow shows up
    if (f.path.startsWith('.kennel/')) continue
    const key = areaOf(f.path)
    const a = acc.get(key) ?? { fileCount: 0, bytes: 0, languages: {} }
    a.fileCount += 1
    a.bytes += f.size
    const ext = extOf(f.path)
    if (ext) {
      a.languages[ext] = (a.languages[ext] ?? 0) + 1
      languages[ext] = (languages[ext] ?? 0) + 1
    }
    acc.set(key, a)
  }

  // Keep EVERY real area (each entry is tiny — {key,counts}); never fold into a
  // synthetic "(other)" key, because file/commit shards are keyed by the real
  // areaOf() and a synthetic key would be unqueryable. The Walker tools cap the
  // DISPLAYED list, so a huge monorepo stays readable without losing addressability.
  const areas: KnowledgeArea[] = [...acc.entries()]
    .map(([key, a]) => ({ key, path: key === '(root)' ? '.' : key, ...a }))
    .sort((x, y) => y.fileCount - x.fileCount)

  setStatus(project, { scanned: fileTotal, total: fileTotal, areas: areas.length, detail: 'Building area map…' })
  return { areas, languages, fileTotal }
}

function topLangs(languages: Record<string, number>, n = 4): string {
  return Object.entries(languages)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([e, c]) => `${e}·${c}`)
    .join(' ')
}

function renderIndexMd(project: Project, meta: KnowledgeMeta, areas: KnowledgeArea[]): string {
  const lines: string[] = []
  lines.push(`# Knowledge map — ${project.name}`)
  lines.push('')
  lines.push(
    `_Derived, rebuildable index (git is source of truth). ${areas.length} areas · ` +
      `${meta.commitsAnnotated} commits annotated · ${meta.filesLearned} files learned._`
  )
  lines.push('')
  lines.push('| Area | Files | Top languages | Purpose |')
  lines.push('| --- | ---: | --- | --- |')
  for (const a of areas) {
    lines.push(`| \`${a.path}\` | ${a.fileCount} | ${topLangs(a.languages)} | ${a.purpose ?? '—'} |`)
  }
  lines.push('')
  return lines.join('\n')
}

/** Create or refresh the area map + meta for a project at the given commit.
 *  Preserves any existing per-area `purpose` (Phase-2 LLM output). */
async function rebuildAreaMap(project: Project, commit: string): Promise<KnowledgeMeta> {
  const prevAreas = (await readJson<KnowledgeArea[]>(areasPath(project.path))) ?? []
  const purposes = new Map(prevAreas.filter((a) => a.purpose).map((a) => [a.key, a.purpose!]))
  const prevMeta = await readJson<KnowledgeMeta>(metaPath(project.path))

  const { areas, languages } = await buildAreaMap(project, commit)
  for (const a of areas) if (purposes.has(a.key)) a.purpose = purposes.get(a.key)

  const meta: KnowledgeMeta = {
    schemaVersion: SCHEMA_VERSION,
    rootCommit: prevMeta?.rootCommit ?? commit,
    lastSeenCommit: commit,
    areas: areas.length,
    commitsAnnotated: prevMeta?.commitsAnnotated ?? 0,
    filesLearned: prevMeta?.filesLearned ?? 0,
    languages,
    areasBuiltAt: Date.now(),
    updatedAt: Date.now()
  }
  await writeJsonAtomic(areasPath(project.path), areas)
  await writeJsonAtomic(metaPath(project.path), meta)
  await writeFile(indexPath(project.path), renderIndexMd(project, meta, areas), 'utf8')
  return meta
}

// ── public lifecycle: called when a project becomes active ───────────────────

/** Ensure the project's knowledge index exists and is caught up. Runs in the
 *  background (fire-and-forget from the IPC handler) — emits progress, never
 *  throws into the caller. Bootstraps on an existing/imported codebase the first
 *  time; on later opens it refreshes the area map and reconciles the head. */
export function initProjectKnowledge(project: Project): void {
  // Synchronously (before the handler returns / any node commits) ensure the
  // cache is excluded AND untracked — so it can never ride into a commit.
  ensureKennelExcluded(project.path)
  // Seed the pill from disk ONLY when nothing is in flight, so a re-open/rebuild
  // during a live ingest doesn't clobber 'ingesting' progress with stale meta.
  if (!statuses.has(project.id)) {
    setStatus(project, statusFromMeta(readJsonSync<KnowledgeMeta>(metaPath(project.path))))
  }
  void enqueue(project.id, async () => {
    try {
      if (!store.hasProject(project.id)) return
      const head = await currentHead(project.path).catch(() => null)
      if (!head) return
      const existed = existsSync(metaPath(project.path))
      const meta = await rebuildAreaMap(project, head)
      setStatus(project, {
        phase: 'ready',
        areas: meta.areas,
        commitsAnnotated: meta.commitsAnnotated,
        filesLearned: meta.filesLearned,
        lastIngestedCommit: meta.lastSeenCommit,
        lastError: null,
        detail: existed ? undefined : 'Mapped codebase'
      })
    } catch (e: any) {
      setStatus(project, { phase: 'error', lastError: e?.message ?? String(e) })
    }
  })
}

// ── Tier-1 ingest: annotate a finished node's commit (deterministic, no LLM) ──

export interface IngestInput {
  project: Project
  nodeId: string
  commit: string
  parentCommit: string | null
  title: string
  summary?: string
  digest?: NodeDigest
  /** When the node ended in error. */
  errorMessage?: string
}

function mapStatusLetter(s: NameStatusEntry['status']): KnowledgeFileStatus {
  return s
}

/** Annotate one finished node into the index: write its commit shard and bump
 *  the touched files' notes. Cheap (one `git diff --name-status` + a few JSON
 *  writes) and serialized per project. Flips the node's "semantic captured" badge.
 *  Idempotent: re-ingesting the same commit doesn't double-count or re-bump. */
export function ingestNode(input: IngestInput): void {
  const { project, nodeId, commit, parentCommit } = input
  void enqueue(project.id, async () => {
    try {
      // The project may have been removed/switched between finalize and this turn
      // of the queue — bail rather than write a stale project's badge/state.
      if (!store.hasProject(project.id)) return
      setStatus(project, { phase: 'ingesting', detail: `Learning: ${input.title}` })

      // Whether THIS commit has been annotated before — drives idempotency.
      const isNew = !existsSync(commitPath(project.path, commit))

      const changes = parentCommit
        ? await nameStatus(project.path, parentCommit, commit).catch(() => [])
        : []
      const files = changes
        .filter((c) => !c.path.startsWith('.kennel/'))
        .map((c) => ({
          path: c.path,
          status: mapStatusLetter(c.status),
          ...(c.oldPath ? { oldPath: c.oldPath } : {})
        }))

      const outcome: KnowledgeCommit['outcome'] = input.errorMessage
        ? 'error'
        : input.digest?.outcome ?? 'done'
      const why =
        input.errorMessage ??
        input.summary ??
        (input.digest?.keyFindings?.length ? input.digest.keyFindings.join('; ') : undefined)

      const commitEntry: KnowledgeCommit = {
        sha: commit,
        parent: parentCommit,
        nodeId,
        title: input.title,
        outcome,
        why: why ? why.slice(0, 600) : undefined,
        findings: input.digest?.keyFindings?.slice(0, 8),
        blockedOn: input.digest?.blockedOn,
        // Cap the stored file list so one huge-diff node can't bloat the shard
        // (or every bulk read of the recent index).
        files: files.slice(0, MAX_COMMIT_FILES),
        at: Date.now()
      }
      await writeJsonAtomic(commitPath(project.path, commit), commitEntry)
      await pushRecentCommit(project.path, commitEntry)

      // Update per-file notes, grouped by area shard (one read-modify-write each).
      // Touch/notes are bumped only for a genuinely NEW (commit,path) pair, so a
      // re-ingest of the same commit is a no-op for counts and history.
      const byArea = new Map<string, typeof files>()
      for (const f of files) {
        const arr = byArea.get(areaOf(f.path)) ?? []
        arr.push(f)
        byArea.set(areaOf(f.path), arr)
      }
      let newlyLearned = 0
      for (const [areaKey, group] of byArea) {
        const shardFile = filesShardPath(project.path, areaKey)
        const shard = (await readJson<Record<string, KnowledgeFile>>(shardFile)) ?? {}
        for (const f of group) {
          const existing = shard[f.path]
          if (existing && existing.lastCommit === commit) continue // already ingested this commit
          if (!existing) newlyLearned += 1
          const note = input.errorMessage
            ? `error in “${input.title}”`
            : input.summary
              ? input.summary.slice(0, 140)
              : `${f.status} by “${input.title}”`
          const notes = [...(existing?.notes ?? []), note].slice(-MAX_FILE_NOTES)
          shard[f.path] = {
            path: f.path,
            lastCommit: commit,
            lastNodeId: nodeId,
            touches: (existing?.touches ?? 0) + 1,
            lastStatus: f.status,
            notes,
            updatedAt: Date.now()
          }
        }
        await writeJsonAtomic(shardFile, evictOldest(shard, MAX_SHARD_FILES))
      }

      // Update meta counters (idempotent on re-ingest).
      const meta = (await readJson<KnowledgeMeta>(metaPath(project.path))) ?? {
        schemaVersion: SCHEMA_VERSION,
        rootCommit: parentCommit,
        lastSeenCommit: commit,
        areas: 0,
        commitsAnnotated: 0,
        filesLearned: 0,
        languages: {},
        areasBuiltAt: 0,
        updatedAt: Date.now()
      }
      if (isNew) meta.commitsAnnotated += 1
      meta.filesLearned += newlyLearned
      meta.lastSeenCommit = commit
      meta.updatedAt = Date.now()
      await writeJsonAtomic(metaPath(project.path), meta)

      // Flip the node badge on the RIGHT project (by id, not the active record —
      // a project switch may have happened) and refresh the pill only if it's
      // still the open project (else the badge persists and shows on next open).
      store.patchNodeIn(project.id, nodeId, { knowledgeIngested: true })
      setStatus(project, {
        phase: 'ready',
        commitsAnnotated: meta.commitsAnnotated,
        filesLearned: meta.filesLearned,
        lastIngestedCommit: commit,
        detail: undefined
      })
      if (store.getProject()?.id === project.id) sendState(store.getState())
    } catch (e: any) {
      setStatus(project, { phase: 'error', lastError: e?.message ?? String(e) })
    }
  })
}

/** Drop the oldest entries (by updatedAt) when a files shard exceeds `cap`, so a
 *  long-lived area never grows without bound. Keeps the most recently touched. */
function evictOldest(shard: Record<string, KnowledgeFile>, cap: number): Record<string, KnowledgeFile> {
  const keys = Object.keys(shard)
  if (keys.length <= cap) return shard
  const keep = keys
    .map((k) => shard[k])
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, cap)
  const out: Record<string, KnowledgeFile> = {}
  for (const f of keep) out[f.path] = f
  return out
}

/** Maintain commits/_recent.json — a bounded, newest-first index that ALL bulk
 *  commit reads use, so query memory stays O(MAX_RECENT_INDEX) no matter how many
 *  per-sha shards accumulate on disk. Idempotent on sha (re-ingest replaces). */
async function pushRecentCommit(projectPath: string, entry: KnowledgeCommit): Promise<void> {
  const file = recentPath(projectPath)
  const cur = (await readJson<KnowledgeCommit[]>(file)) ?? []
  const next = [entry, ...cur.filter((c) => c.sha !== entry.sha)].slice(0, MAX_RECENT_INDEX)
  await writeJsonAtomic(file, next)
}

// ── queries (read-only; safe to run without the write queue) ─────────────────

export async function knowledgeMap(project: Project): Promise<KnowledgeMap | null> {
  const meta = await readJson<KnowledgeMeta>(metaPath(project.path))
  const areas = (await readJson<KnowledgeArea[]>(areasPath(project.path))) ?? []
  if (!meta && !areas.length) return null
  const head = await currentHead(project.path).catch(() => null)
  return {
    phase: (statuses.get(project.id)?.phase ?? 'ready') as KnowledgePhase,
    rootCommit: meta?.rootCommit ?? null,
    areas,
    commitsAnnotated: meta?.commitsAnnotated ?? 0,
    filesLearned: meta?.filesLearned ?? 0,
    languages: meta?.languages ?? {},
    stale: Boolean(head && meta?.lastSeenCommit && head !== meta.lastSeenCommit)
  }
}

async function loadAreaFiles(project: Project, areaKey: string): Promise<KnowledgeFile[]> {
  const shard = (await readJson<Record<string, KnowledgeFile>>(filesShardPath(project.path, areaKey))) ?? {}
  // Filter by real area: two distinct keys can slugify to the same shard file, so
  // a shard may hold foreign entries — keep only this area's (shard is path-keyed).
  return Object.values(shard)
    .filter((f) => areaOf(f.path) === areaKey)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

async function loadCommitsForArea(project: Project, areaKey: string, limit: number): Promise<KnowledgeCommit[]> {
  const commits = await allCommits(project)
  return commits
    .filter((c) => c.files.some((f) => areaOf(f.path) === areaKey))
    .slice(0, limit)
}

export async function knowledgeArea(project: Project, areaKey: string): Promise<KnowledgeAreaDetail | null> {
  const areas = (await readJson<KnowledgeArea[]>(areasPath(project.path))) ?? []
  const area = areas.find((a) => a.key === areaKey || a.path === areaKey) ?? null
  const files = area ? await loadAreaFiles(project, area.key) : await loadAreaFiles(project, areaKey)
  const recentCommits = await loadCommitsForArea(project, area?.key ?? areaKey, MAX_RECENT_COMMITS)
  return {
    area,
    files: files.slice(0, MAX_AREA_FILES),
    recentCommits,
    truncated: files.length > MAX_AREA_FILES
  }
}

/** Recent commit annotations, newest first — read from the BOUNDED index, so
 *  query memory stays O(MAX_RECENT_INDEX) however many per-sha shards exist on
 *  disk. getNodeKnowledge still reads a specific sha's full shard directly. */
async function allCommits(project: Project): Promise<KnowledgeCommit[]> {
  return (await readJson<KnowledgeCommit[]>(recentPath(project.path))) ?? []
}

export async function knowledgeHistory(project: Project, target: string): Promise<KnowledgeCommit[]> {
  const commits = await allCommits(project)
  const t = target.replace(/^[./]+|\/+$/g, '')
  if (!t || t === '.' || t === '(root)') return commits.slice(0, MAX_RECENT_COMMITS)
  return commits
    .filter((c) => c.files.some((f) => f.path === t || f.path.startsWith(`${t}/`) || areaOf(f.path) === t))
    .slice(0, MAX_RECENT_COMMITS)
}

export async function knowledgeFile(project: Project, path: string): Promise<KnowledgeFile | null> {
  const shard = (await readJson<Record<string, KnowledgeFile>>(filesShardPath(project.path, areaOf(path)))) ?? {}
  return shard[path] ?? null
}

export async function getNodeKnowledge(
  project: Project,
  nodeId: string,
  commit: string
): Promise<NodeKnowledge | null> {
  const c = await readJson<KnowledgeCommit>(commitPath(project.path, commit))
  if (!c) return { commit: null, files: [] }
  const files: KnowledgeFile[] = []
  for (const f of c.files.slice(0, 60)) {
    const kf = await knowledgeFile(project, f.path)
    if (kf) files.push(kf)
  }
  return { commit: c, files }
}

export async function searchKnowledge(project: Project, query: string): Promise<KnowledgeSearchResult> {
  const q = query.trim().toLowerCase()
  if (!q) return { hits: [], truncated: false }
  const hits: KnowledgeSearchHit[] = []

  const areas = (await readJson<KnowledgeArea[]>(areasPath(project.path))) ?? []
  for (const a of areas) {
    const hay = `${a.key} ${a.path} ${a.purpose ?? ''}`.toLowerCase()
    if (hay.includes(q)) hits.push({ kind: 'area', ref: a.key, title: a.path, snippet: a.purpose ?? `${a.fileCount} files` })
  }

  const commits = await allCommits(project)
  for (const c of commits) {
    const hay = `${c.title ?? ''} ${c.why ?? ''} ${(c.findings ?? []).join(' ')}`.toLowerCase()
    if (hay.includes(q)) {
      hits.push({
        kind: 'commit',
        ref: c.sha,
        title: c.title ?? c.sha.slice(0, 8),
        snippet: (c.why ?? c.findings?.[0] ?? '').slice(0, 160)
      })
    }
    if (hits.length >= MAX_SEARCH_HITS * 2) break
  }

  // file notes (scan shards)
  const filesDir = join(kdir(project.path), 'files')
  let shardNames: string[] = []
  try {
    shardNames = (await readdir(filesDir)).filter((n) => n.endsWith('.json'))
  } catch {
    shardNames = []
  }
  for (const n of shardNames) {
    const shard = (await readJson<Record<string, KnowledgeFile>>(join(filesDir, n))) ?? {}
    for (const f of Object.values(shard)) {
      const hay = `${f.path} ${(f.notes ?? []).join(' ')}`.toLowerCase()
      if (hay.includes(q)) hits.push({ kind: 'file', ref: f.path, title: f.path, snippet: (f.notes ?? []).slice(-1)[0] ?? '' })
      if (hits.length >= MAX_SEARCH_HITS * 3) break
    }
  }

  return { hits: hits.slice(0, MAX_SEARCH_HITS), truncated: hits.length > MAX_SEARCH_HITS }
}

/** Forget a project's in-memory knowledge state (on remove). Status is pure cache
 *  so it's dropped eagerly; the serialization chain is drained first (any queued
 *  ingest bails via the hasProject guard) and removed only if not since replaced. */
export function forgetKnowledge(projectId: string): void {
  statuses.delete(projectId)
  const stored = chains.get(projectId)
  if (stored) {
    void stored.finally(() => {
      if (chains.get(projectId) === stored) chains.delete(projectId)
    })
  }
}
