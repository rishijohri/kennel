import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, promises as fs, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DiffStat } from '@shared/types'

const pexec = promisify(execFile)

const MAX_BUFFER = 64 * 1024 * 1024 // 64MB — large diffs / file listings

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await pexec('git', args, { cwd, maxBuffer: MAX_BUFFER })
  return stdout
}

/** Like git() but never throws — returns '' on failure. Useful for probes. */
async function gitSafe(cwd: string, args: string[]): Promise<string> {
  try {
    return await git(cwd, args)
  } catch {
    return ''
  }
}

async function isRepo(cwd: string): Promise<boolean> {
  const out = await gitSafe(cwd, ['rev-parse', '--is-inside-work-tree'])
  return out.trim() === 'true'
}

async function hasCommits(cwd: string): Promise<boolean> {
  const out = await gitSafe(cwd, ['rev-parse', '--verify', 'HEAD'])
  return out.trim().length > 0
}

async function isDirty(cwd: string): Promise<boolean> {
  const out = await gitSafe(cwd, ['status', '--porcelain'])
  return out.trim().length > 0
}

async function ensureIdentity(cwd: string): Promise<void> {
  const email = (await gitSafe(cwd, ['config', 'user.email'])).trim()
  if (!email) await gitSafe(cwd, ['config', 'user.email', 'agent@kennel.dev'])
  const name = (await gitSafe(cwd, ['config', 'user.name'])).trim()
  if (!name) await gitSafe(cwd, ['config', 'user.name', 'Kennel'])
}

/**
 * Ensure Kennel's derived cache directory `.kennel/` is ignored AT EVERY COMMIT
 * via `.git/info/exclude` (commit-independent, unlike a versioned .gitignore), so
 * `git add -A` never stages it and `git clean -fd` on node checkout never deletes
 * it. ALSO untracks it if a prior session / import / clone left it committed —
 * an exclude entry alone can't untrack an already-tracked path, so we reconcile
 * the index with `git rm --cached` (kept on disk; the next commit drops it).
 * Sync, best-effort, idempotent. Must run BEFORE any `git add -A` in this repo.
 */
export function ensureKennelExcluded(path: string): void {
  try {
    const gitDir = join(path, '.git')
    if (!existsSync(gitDir)) return
    const exclude = join(gitDir, 'info', 'exclude')
    let body = ''
    try {
      body = readFileSync(exclude, 'utf8')
    } catch {
      body = ''
    }
    const has = body.split('\n').some((l) => l.trim() === '.kennel/' || l.trim() === '.kennel')
    if (!has) {
      mkdirSync(join(gitDir, 'info'), { recursive: true })
      const prefix = body.length && !body.endsWith('\n') ? '\n' : ''
      writeFileSync(exclude, `${body}${prefix}# Kennel derived knowledge cache (do not commit)\n.kennel/\n`, 'utf8')
    }
    // Drop a once-tracked cache from the index (no-op when untracked); leaves
    // files on disk. Runs every time (cheap, idempotent) so an externally-tracked
    // .kennel/ from a clone/import is scrubbed on open, not committed forever.
    try {
      execFileSync('git', ['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', '.kennel'], {
        cwd: path,
        stdio: 'ignore'
      })
    } catch {
      // ignore — not tracked, or git unavailable; the exclude entry still holds
    }
  } catch {
    // Non-fatal: the cache is rebuildable; worst case it would be visible to git.
  }
}

/**
 * Make sure `path` is a git repo with at least one commit and a clean tree,
 * then return the SHA that becomes the project's root node.
 */
export async function ensureRepo(path: string): Promise<string> {
  if (!(await isRepo(path))) {
    await git(path, ['init'])
  }
  await ensureIdentity(path)
  // Exclude (and untrack) the derived cache BEFORE staging, so a pre-existing
  // .kennel/ on disk can never ride into the initial/snapshot commit below.
  ensureKennelExcluded(path)

  if (!(await hasCommits(path))) {
    await git(path, ['add', '-A'])
    await git(path, ['commit', '--allow-empty', '-m', 'kennel: initial import'])
  } else if (await isDirty(path)) {
    await git(path, ['add', '-A'])
    await git(path, ['commit', '--allow-empty', '-m', 'kennel: snapshot on open'])
  }
  return (await git(path, ['rev-parse', 'HEAD'])).trim()
}

/** Pin a commit under refs/kennel/<nodeId> so it is never garbage-collected. */
export async function pinNode(path: string, nodeId: string, commit: string): Promise<void> {
  await git(path, ['update-ref', `refs/kennel/${nodeId}`, commit])
}

export async function unpinNode(path: string, nodeId: string): Promise<void> {
  await gitSafe(path, ['update-ref', '-d', `refs/kennel/${nodeId}`])
}

/**
 * Archive a node's pin instead of dropping it: move refs/kennel/<id> to
 * refs/kennel/archived/<id> so the commit is STILL retained (never GC-eligible)
 * and the deleted node's codebase state remains recoverable. `commit` is the
 * node's own commit (authoritative), so this works even if the live ref is gone.
 */
export async function archiveNodeRef(path: string, nodeId: string, commit: string): Promise<void> {
  await git(path, ['update-ref', `refs/kennel/archived/${nodeId}`, commit])
  await gitSafe(path, ['update-ref', '-d', `refs/kennel/${nodeId}`])
}

/**
 * Force the working tree to exactly match `commit` (detached HEAD).
 * Used when the user selects a node — the folder then reflects that state.
 * `checkout --force` resets tracked files; `clean -fd` removes untracked files
 * that don't belong to this commit so they can't leak into the next snapshot.
 * Ignored files (node_modules, build output) are left untouched (no `-x`).
 */
export async function checkoutCommit(path: string, commit: string): Promise<void> {
  await git(path, ['checkout', '--force', '--detach', commit])
  await gitSafe(path, ['clean', '-fd'])
}

/**
 * Stage everything and commit on top of the currently checked-out commit,
 * producing a new child commit. Returns the new SHA.
 */
export async function commitState(path: string, message: string): Promise<string> {
  await git(path, ['add', '-A'])
  await git(path, ['commit', '--allow-empty', '-m', message])
  return (await git(path, ['rev-parse', 'HEAD'])).trim()
}

/**
 * Materialize `commit` into a fresh, detached git worktree at `worktreePath`.
 * Used to give a Park workflow run an isolated, real checkout of the codebase
 * (frozen at the Park's base commit) without ever touching the main working tree.
 */
export async function addWorktree(
  repoPath: string,
  worktreePath: string,
  commit: string
): Promise<void> {
  await git(repoPath, ['worktree', 'add', '--detach', worktreePath, commit])
}

/** Remove a worktree created with addWorktree (best-effort; never throws). */
export async function removeWorktree(repoPath: string, worktreePath: string): Promise<void> {
  await gitSafe(repoPath, ['worktree', 'remove', '--force', worktreePath])
  // Drop any stale administrative entry if the dir was already gone.
  await gitSafe(repoPath, ['worktree', 'prune'])
}

/** Recursive file listing for a commit, without touching the working tree. */
export async function listTree(path: string, commit: string): Promise<string[]> {
  const out = await gitSafe(path, ['ls-tree', '-r', '--name-only', commit])
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}

/** File contents at a commit, read from the object store (no checkout). */
export async function showFile(path: string, commit: string, relPath: string): Promise<string> {
  return gitSafe(path, ['show', `${commit}:${relPath}`])
}

/** Like showFile but THROWS if the path is absent/errored (vs returning '') — lets
 *  callers distinguish a genuinely empty file from a missing one. */
export async function showFileStrict(path: string, commit: string, relPath: string): Promise<string> {
  return git(path, ['show', `${commit}:${relPath}`])
}

/** Unified diff between two commits. */
export async function diff(path: string, fromCommit: string, toCommit: string): Promise<string> {
  return gitSafe(path, ['diff', '--no-color', fromCommit, toCommit])
}

export async function diffStat(
  path: string,
  fromCommit: string,
  toCommit: string
): Promise<DiffStat> {
  const out = await gitSafe(path, ['diff', '--numstat', fromCommit, toCommit])
  let insertions = 0
  let deletions = 0
  let filesChanged = 0
  for (const line of out.split('\n')) {
    const t = line.trim()
    if (!t) continue
    const [add, del] = t.split('\t')
    filesChanged += 1
    if (add !== '-') insertions += Number(add) || 0
    if (del !== '-') deletions += Number(del) || 0
  }
  return { filesChanged, insertions, deletions }
}

/** Short one-line summary of changed files for a node title/summary. */
export async function changedFiles(
  path: string,
  fromCommit: string,
  toCommit: string
): Promise<string[]> {
  const out = await gitSafe(path, ['diff', '--name-only', fromCommit, toCommit])
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}

export interface NameStatusEntry {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T'
  path: string
  oldPath?: string
}

/** Per-file change list with git status (A/M/D/R/C/T). Renames/copies carry oldPath. */
export async function nameStatus(
  path: string,
  fromCommit: string,
  toCommit: string
): Promise<NameStatusEntry[]> {
  // -z gives NUL-separated records; rename/copy emit status\0old\0new, others status\0path.
  const out = await gitSafe(path, ['diff', '--name-status', '-z', fromCommit, toCommit])
  const parts = out.split('\0').filter((p) => p.length > 0)
  const entries: NameStatusEntry[] = []
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++]
    const letter = code[0] as NameStatusEntry['status']
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i++]
      const newPath = parts[i++]
      entries.push({ status: letter, path: newPath, oldPath })
    } else if ('AMDT'.includes(letter)) {
      entries.push({ status: letter, path: parts[i++] })
    } else {
      // Unknown/unmerged — surface as a modification so it's still viewable.
      entries.push({ status: 'M', path: parts[i++] })
    }
  }
  return entries
}

export async function currentHead(path: string): Promise<string> {
  return (await git(path, ['rev-parse', 'HEAD'])).trim()
}

// ── Node provenance in commit messages (line → node blame) ───────────────────

/** The trailer block stamped into every node's commit so a line of code can be
 *  traced back to the node/run that wrote it. */
export function kennelTrailers(nodeId: string, runId: string): string {
  return `Kennel-Node: ${nodeId}\nKennel-Run: ${runId}`
}

/** Parse the Kennel-Node / Kennel-Run trailers out of a commit message. Pure. */
export function parseKennelTrailers(message: string): { nodeId?: string; runId?: string } {
  const nodeId = /^Kennel-Node:[ \t]*(\S+)[ \t]*$/m.exec(message)?.[1]
  const runId = /^Kennel-Run:[ \t]*(\S+)[ \t]*$/m.exec(message)?.[1]
  return { nodeId, runId }
}

/**
 * Blame one line of a file to the commit that last changed it, and resolve that
 * commit back to the node/run that wrote it via the commit trailers. Returns null
 * only when the line/file can't be blamed (genuine uncertainty — e.g. an
 * uncommitted or nonexistent line); a blamed commit with no Kennel trailers still
 * returns its sha with undefined ids (e.g. a hand-made commit).
 */
export async function blameLine(
  path: string,
  relPath: string,
  line: number
): Promise<{ commit: string; nodeId?: string; runId?: string } | null> {
  const out = await gitSafe(path, ['blame', '-L', `${line},${line}`, '--porcelain', '--', relPath])
  const sha = out.split(/\s/)[0]
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return null
  const msg = await gitSafe(path, ['show', '-s', '--format=%B', sha])
  return { commit: sha, ...parseKennelTrailers(msg) }
}

export interface WorkingChange {
  /** Repo-relative path of the changed entry. */
  path: string
  /** True for an untracked (new) file, false for a tracked modification/deletion. */
  untracked: boolean
}

/**
 * The current working-tree changes vs HEAD, as repo-relative paths. Ignored files
 * (node_modules, build output) are excluded — `git status` omits them by default —
 * so build artifacts never appear here. Renames/moves in an unstaged tree show up
 * as a deletion + an untracked file, so single-path parsing is complete.
 */
export async function porcelainStatus(path: string): Promise<WorkingChange[]> {
  const out = await gitSafe(path, ['status', '--porcelain', '-z'])
  const records = out.split('\0')
  const changes: WorkingChange[] = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (!rec) continue
    // Format: "XY <path>" — two status chars, a space, then the path. A rename/
    // copy ("R"/"C" in either column) emits a SECOND bare record holding the
    // ORIGIN path; consume it here or it would be misparsed as its own entry.
    const code = rec.slice(0, 2)
    const p = rec.slice(3)
    if (!p) continue
    changes.push({ path: p, untracked: code === '??' })
    if (code.includes('R') || code.includes('C')) {
      const origin = records[++i]
      // The origin is a tracked path that no longer exists at its old location —
      // a real change in its own right (a rename is a delete + an add).
      if (origin) changes.push({ path: origin, untracked: false })
    }
  }
  return changes
}

/**
 * Undo one working-tree change: restore a tracked file to its HEAD state, or
 * delete an untracked file. Throws if git fails on a tracked restore (a real
 * failure to surface — we must not leave an out-of-scope change in place and
 * report success).
 *
 * The restore source must be HEAD, not the index (`git checkout -- <path>`
 * restores FROM the index) — otherwise `edit && git add` would survive the
 * revert and be swept into the node's commit, defeating the write gate.
 */
export async function revertPath(path: string, relPath: string, untracked: boolean): Promise<void> {
  // HEAD is authoritative, and the `untracked` flag is only a status HINT: a file
  // that exists at HEAD is ALWAYS restored (index + worktree) and NEVER deleted —
  // even when a status record labels it untracked. `git rm --cached other.ts`
  // (file left on disk) reports the same path as BOTH a staged deletion and a `??`
  // untracked entry; trusting the untracked half would fs.rm a fully-intact,
  // out-of-scope file, so containment would DESTROY the very file it must protect.
  const inHead =
    !untracked || (await git(path, ['cat-file', '-e', `HEAD:${relPath}`]).then(() => true, () => false))
  if (inHead) {
    // Restores BOTH the index and the working tree to HEAD's version. If the path
    // isn't actually tracked at HEAD (a staged-new file), this errors — fall back
    // to removing it below.
    try {
      await git(path, ['checkout', 'HEAD', '--', relPath])
      return
    } catch {
      // Not at HEAD after all — treat as new (unstage + remove) below.
    }
  }
  // Absent from HEAD (genuinely new: untracked on disk, a staged add, or the new
  // side of a staged rename): unstage it if needed, then remove it from the tree.
  await git(path, ['rm', '-f', '-r', '--cached', '--ignore-unmatch', '--', relPath])
  await fs.rm(join(path, relPath), { force: true, recursive: true })
}

// ── Read-only codebase navigation (object store; never touches the working tree) ──

/** Files (blobs) under `subdir` at `commit`, with byte sizes. Recursive + flat.
 *  Used by the Walker's read-only navigation to map a large codebase. */
export async function lsTreeSized(
  path: string,
  commit: string,
  subdir?: string
): Promise<{ path: string; size: number }[]> {
  const args = ['ls-tree', '-r', '-l', commit]
  if (subdir && subdir !== '.') args.push('--', subdir)
  const out = await gitSafe(path, args)
  const files: { path: string; size: number }[] = []
  for (const line of out.split('\n')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    // "<mode> <type> <sha> <size>\t<path>"
    const meta = line.slice(0, tab).trim().split(/\s+/)
    files.push({ path: line.slice(tab + 1), size: Number(meta[3]) || 0 })
  }
  return files
}

/** Grep the tree at `commit` (no checkout). Returns "path:line:text" matches
 *  (the leading "<commit>:" prefix git adds is stripped), capped at `max`. */
export async function grepTree(
  path: string,
  commit: string,
  query: string,
  opts: { regex?: boolean; ignoreCase?: boolean; max?: number; pathspec?: string } = {}
): Promise<{ matches: string[]; truncated: boolean }> {
  const args = ['grep', '-n', '-I', '--no-color']
  if (opts.ignoreCase) args.push('-i')
  args.push(opts.regex ? '-E' : '-F', '-e', query, commit)
  if (opts.pathspec && opts.pathspec !== '.') args.push('--', opts.pathspec)
  // git grep exits 1 with no matches → gitSafe yields '' (not an error).
  const out = await gitSafe(path, args)
  const prefix = `${commit}:`
  const all = out
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l))
  const max = opts.max ?? 80
  return { matches: all.slice(0, max), truncated: all.length > max }
}
