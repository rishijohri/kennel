import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AcceptCheck,
  NodeStatus,
  Verification,
  VerificationCheck
} from '@shared/types'

/**
 * The verification layer: "done" is a verdict the HARNESS grants by running
 * acceptance checks itself — never a claim the model can make. A node that
 * changed code is `done` only if its checks passed; otherwise it is `unverified`.
 * The model never executes these commands, so it cannot fake or skip them.
 */

const CHECK_TIMEOUT_MS = 180_000
const OUTPUT_TAIL = 4000

/** Judge one check's result. Pure. Default expectation is a zero exit code. */
export function judgeCheck(check: AcceptCheck, exitCode: number | null, output: string): boolean {
  switch (check.expect ?? 'exit-zero') {
    case 'exit-zero':
      return exitCode === 0
    case 'exit-nonzero':
      return exitCode != null && exitCode !== 0
    case 'output-contains':
      return Boolean(check.pattern) && output.toLowerCase().includes(check.pattern!.toLowerCase())
    case 'output-matches':
      if (!check.pattern) return false
      // The pattern is model/user-supplied (uncertain input) — an invalid regex
      // fails the check rather than crashing the run.
      try {
        return new RegExp(check.pattern).test(output)
      } catch {
        return false
      }
    default:
      return false
  }
}

/**
 * The node status a code-changing agentic node earns. THE INVARIANT: a node that
 * changed files is `done` only when verification passed; a failed or unchecked
 * verification yields `unverified`. A node that changed nothing has nothing to
 * verify and is `done`. Pure.
 */
export function deriveAgenticStatus(changedFiles: number, verification: Verification): NodeStatus {
  if (changedFiles <= 0) return 'done'
  return verification.status === 'passed' ? 'done' : 'unverified'
}

/** The digest outcome the harness records, overriding any model self-report: a
 *  node whose checks did not pass can never carry outcome 'done'. Pure. */
export function outcomeForStatus(status: NodeStatus): 'done' | 'partial' | 'blocked' {
  if (status === 'error') return 'blocked'
  if (status === 'unverified') return 'partial'
  return 'done'
}

/**
 * Auto-derive a default acceptance check from a project's package.json when the
 * Walker declared none: prefer a typecheck, then a build. NEVER the `test`
 * script (npm's default placeholder exits 1, which would fail every node). Pure
 * over the parsed manifest. Returns [] when nothing safe is detectable.
 */
export function defaultAcceptChecksFromPackageJson(pkg: unknown): AcceptCheck[] {
  const scripts =
    pkg && typeof pkg === 'object' && (pkg as any).scripts && typeof (pkg as any).scripts === 'object'
      ? ((pkg as any).scripts as Record<string, unknown>)
      : {}
  const has = (name: string) => typeof scripts[name] === 'string' && (scripts[name] as string).trim().length > 0
  if (has('typecheck')) return [{ command: 'npm run typecheck', expect: 'exit-zero' }]
  if (has('tsc')) return [{ command: 'npm run tsc', expect: 'exit-zero' }]
  if (has('build')) return [{ command: 'npm run build', expect: 'exit-zero' }]
  return []
}

/** Read + parse package.json at projectPath, returning its default checks. Missing
 *  or malformed manifest ⇒ no default (genuine uncertainty ⇒ node stays unchecked). */
export function defaultAcceptChecks(projectPath: string): AcceptCheck[] {
  const pkgPath = join(projectPath, 'package.json')
  if (!existsSync(pkgPath)) return []
  let pkg: unknown
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return []
  }
  return defaultAcceptChecksFromPackageJson(pkg)
}

// ── Stub / non-functional smell (heuristic, flags — never a hard fail) ────────

const STUB_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\bTODO\b/, label: 'TODO' },
  { re: /\bFIXME\b/, label: 'FIXME' },
  { re: /not\s+implemented/i, label: '"not implemented"' },
  { re: /NotImplementedError/, label: 'NotImplementedError' },
  { re: /throw\s+new\s+Error\(\s*['"`](?:not implemented|unimplemented|stub|todo)/i, label: 'stub throw' },
  { re: /\bplaceholder\b/i, label: 'placeholder' }
]

/** Scan ADDED diff lines for stub markers. Returns the distinct smells found.
 *  Heuristic (a real TODO comment trips it too), so callers FLAG, never fail. */
export function stubSmell(addedLines: string[]): string[] {
  const found = new Set<string>()
  for (const line of addedLines) {
    for (const p of STUB_PATTERNS) if (p.re.test(line)) found.add(p.label)
  }
  return [...found]
}

/** The '+' added lines of a unified diff (excludes the +++ file header). */
export function addedLinesOfDiff(diff: string): string[] {
  return diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .map((l) => l.slice(1))
}

// ── Running the checks (the part the model cannot reach) ──────────────────────

function runCheckCommand(
  command: string,
  cwd: string,
  signal: AbortSignal
): Promise<{ exitCode: number | null; output: string; judged: string }> {
  return new Promise((resolveP) => {
    // detached ⇒ the shell gets its own process group on POSIX, so the kill can
    // reach GRANDCHILDREN too. `npm run x` spawns node → tsc; killing only the
    // direct shell leaves them alive holding the stdio pipes, which stalls
    // 'close' indefinitely and makes the timeout/abort a no-op.
    const child = spawn(command, {
      cwd,
      shell: true,
      env: process.env,
      detached: process.platform !== 'win32'
    })
    let out = ''
    let settled = false
    const cap = (t: string) => {
      out += t
      if (out.length > OUTPUT_TAIL * 3) out = out.slice(-OUTPUT_TAIL * 3)
    }
    const killTree = () => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }
    }
    const done = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(killer)
      signal.removeEventListener('abort', onAbort)
      const tail = out.length > OUTPUT_TAIL ? '…' + out.slice(-OUTPUT_TAIL) : out
      // `output` is the bounded tail for the persisted record; `judged` is the
      // full retained buffer so output-contains/-matches see 3× more context.
      resolveP({ exitCode, output: tail, judged: out })
    }
    // Settle immediately on timeout/abort — 'close' can be held open by pipes.
    const killer = setTimeout(() => {
      cap(`\n[verification timed out after ${CHECK_TIMEOUT_MS / 1000}s]`)
      killTree()
      done(-1)
    }, CHECK_TIMEOUT_MS)
    const onAbort = () => {
      killTree()
      done(-1)
    }
    signal.addEventListener('abort', onAbort)
    child.stdout?.on('data', (d) => cap(d.toString()))
    child.stderr?.on('data', (d) => cap(d.toString()))
    child.on('error', (e) => {
      // A command that can't even spawn (e.g. binary not found) is a failed check,
      // not a crash — record it as a non-zero exit with the reason.
      cap(String(e.message))
      done(-1)
    })
    child.on('close', (code) => done(code))
  })
}

/**
 * Run the acceptance checks against the working tree and return the verdict.
 * Runs in the harness (fresh child process), so the model cannot fake the result.
 * No checks ⇒ `unchecked` (the caller decides that's `unverified` for a
 * code-changing node). A single failing check makes the whole verdict `failed`.
 */
export async function runAcceptChecks(
  projectPath: string,
  checks: AcceptCheck[],
  signal: AbortSignal,
  ranAt: number
): Promise<Verification> {
  if (!checks.length) return { status: 'unchecked', checks: [], ranAt }
  const results: VerificationCheck[] = []
  for (const check of checks) {
    if (signal.aborted) break
    const { exitCode, output, judged } = await runCheckCommand(check.command, projectPath, signal)
    results.push({ ...check, exitCode, output, passed: judgeCheck(check, exitCode, judged) })
  }
  // An aborted run must never earn `passed` from a partial prefix of the checks:
  // a real failure is `failed`; interrupted-before-complete with no failure is
  // `unchecked` (nothing conclusive ran) — either way the node stays unverified.
  if (results.some((r) => !r.passed)) return { status: 'failed', checks: results, ranAt }
  const complete = !signal.aborted && results.length === checks.length
  return { status: complete ? 'passed' : 'unchecked', checks: results, ranAt }
}
