/**
 * Live-model eval harness — the mission's measurement instrument.
 *
 * The deterministic test (src/main/agent/agent-loop.integration.test.ts) proves the
 * context-management MECHANISM. This script measures a REAL model's SUCCESS RATE on
 * real coding tasks through Kennel's actual agent loop, comparing two conditions:
 *
 *   - scoped:   focused-task write scope + a served context budget (the mission path)
 *   - unscoped: whole repo, no budget                              (the baseline)
 *
 * It needs a running OpenAI-compatible endpoint (a local llama.cpp server is the
 * point). Configure via env and run `npm run eval`:
 *
 *   KENNEL_EVAL_BASE_URL   e.g. http://127.0.0.1:8080/v1   (required)
 *   KENNEL_EVAL_MODEL      the served model/alias           (required)
 *   KENNEL_EVAL_API_KEY    optional (local servers need none)
 *   KENNEL_EVAL_CTX        served context window in tokens  (default 8192)
 *
 * It is NOT part of `npm test` / CI because it requires a model; it is a real,
 * runnable measurement, not a stub.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runOpenAIAgent } from '../src/main/agent/provider-openai'
import { buildToolset, executeTool, type ToolContext } from '../src/main/agent/tools'
import type { Permissions } from '../src/shared/types'

interface Task {
  name: string
  /** Build the fixture repo; return absolute repo dir. */
  setup: (dir: string) => void
  goal: string
  /** Repo-relative files the task is allowed to edit (scoped condition). */
  focus: string[]
  /** Returns true if the task was completed correctly, inspecting the working tree. */
  check: (dir: string) => boolean
}

const TASKS: Task[] = [
  {
    name: 'add-function',
    setup: (dir) => {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src', 'math.ts'), 'export function add(a: number, b: number) {\n  return a + b\n}\n')
    },
    goal: 'Add a function `subtract(a: number, b: number)` to src/math.ts that returns a - b. Keep the existing add function.',
    focus: ['src/math.ts'],
    check: (dir) => {
      const src = readFileSync(join(dir, 'src', 'math.ts'), 'utf8')
      return /subtract/.test(src) && /a\s*-\s*b/.test(src) && /function add/.test(src)
    }
  },
  {
    name: 'fix-bug',
    setup: (dir) => {
      mkdirSync(join(dir, 'src'), { recursive: true })
      // Bug: references `nam` instead of `name`.
      writeFileSync(join(dir, 'src', 'greet.ts'), "export function greet(name: string) {\n  return 'Hello ' + nam\n}\n")
    },
    goal: 'src/greet.ts has a bug: it references an undefined variable `nam`. Fix it so it uses the `name` parameter.',
    focus: ['src/greet.ts'],
    check: (dir) => {
      const src = readFileSync(join(dir, 'src', 'greet.ts'), 'utf8')
      return /\+\s*name\b/.test(src) && !/\bnam\b/.test(src.replace(/\bname\b/g, ''))
    }
  },
  {
    name: 'change-constant',
    setup: (dir) => {
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src', 'config.ts'), 'export const MAX_RETRIES = 3\nexport const TIMEOUT_MS = 1000\n')
      writeFileSync(join(dir, 'src', 'client.ts'), "import { MAX_RETRIES } from './config'\nexport const retries = MAX_RETRIES\n")
    },
    goal: 'Change the value of MAX_RETRIES to 5 in src/config.ts. Do not change anything else.',
    focus: ['src/config.ts'],
    check: (dir) => {
      const cfg = readFileSync(join(dir, 'src', 'config.ts'), 'utf8')
      return /MAX_RETRIES\s*=\s*5/.test(cfg) && /TIMEOUT_MS\s*=\s*1000/.test(cfg)
    }
  }
]

const PERMS: Permissions = {
  canEditFiles: true,
  canRunBash: false,
  canSearchWeb: false,
  canUseMcp: false,
  canEditCoreMemory: false
}

const SYSTEM =
  'You are an autonomous coding agent. Use your tools to inspect and modify the codebase to accomplish the task. ' +
  'Paths are relative to the project root. When finished, end with a one-line summary.'

interface RunOutcome {
  passed: boolean
  inputTokens: number
  outputTokens: number
  toolRounds: number
  error?: string
}

async function runOne(task: Task, scoped: boolean, cfg: EvalConfig): Promise<RunOutcome> {
  const dir = mkdtempSync(join(tmpdir(), `kennel-eval-${task.name}-`))
  try {
    task.setup(dir)
    let toolRounds = 0
    const ctx: ToolContext = {
      cwd: dir,
      scopeRoot: dir,
      permissions: PERMS,
      signal: AbortSignal.timeout(cfg.timeoutMs),
      ...(scoped ? { writeGlobs: normalizeFocus(task.focus) } : {})
    }
    const scopeBlock = scoped
      ? `\n\nTASK SCOPE — you may only edit: ${task.focus.join(', ')}. Edits to other files are blocked.`
      : ''

    const result = await runOpenAIAgent({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      systemPrompt: SYSTEM + scopeBlock,
      userPrompt: task.goal,
      effort: 'low',
      tools: buildToolset(PERMS),
      execute: (name, input) => {
        toolRounds += 1
        return executeTool(name, input, ctx)
      },
      emit: () => {},
      signal: ctx.signal,
      maxIterations: 20,
      contextBudget: scoped ? cfg.ctx : undefined
    })

    return {
      passed: task.check(dir),
      inputTokens: result.usage?.inputTokens ?? 0,
      outputTokens: result.usage?.outputTokens ?? 0,
      toolRounds
    }
  } catch (err: any) {
    return { passed: false, inputTokens: 0, outputTokens: 0, toolRounds: 0, error: err?.message ?? String(err) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Expand a bare focus path so it also covers itself (mirrors run-manager's globs). */
function normalizeFocus(focus: string[]): string[] {
  const out: string[] = []
  for (const f of focus) {
    out.push(f)
    if (!/[*?{}[\]]/.test(f)) out.push(`${f}/**`)
  }
  return out
}

interface EvalConfig {
  baseUrl: string
  model: string
  apiKey: string
  ctx: number
  timeoutMs: number
}

function readConfig(): EvalConfig | null {
  const baseUrl = process.env.KENNEL_EVAL_BASE_URL
  const model = process.env.KENNEL_EVAL_MODEL
  if (!baseUrl || !model) return null
  return {
    baseUrl,
    model,
    apiKey: process.env.KENNEL_EVAL_API_KEY ?? 'not-needed',
    ctx: Number(process.env.KENNEL_EVAL_CTX) || 8192,
    timeoutMs: Number(process.env.KENNEL_EVAL_TIMEOUT_MS) || 120_000
  }
}

async function main(): Promise<void> {
  const cfg = readConfig()
  if (!cfg) {
    console.error(
      'Live-model eval: set KENNEL_EVAL_BASE_URL and KENNEL_EVAL_MODEL to run.\n' +
        'Example (local llama.cpp on :8080):\n' +
        '  KENNEL_EVAL_BASE_URL=http://127.0.0.1:8080/v1 KENNEL_EVAL_MODEL=my-model npm run eval'
    )
    process.exitCode = 2
    return
  }

  console.log(`Model: ${cfg.model} @ ${cfg.baseUrl}  (ctx budget ${cfg.ctx})\n`)
  const rows: string[] = []
  const totals = { scopedPass: 0, unscopedPass: 0, scopedTok: 0, unscopedTok: 0 }

  for (const task of TASKS) {
    const scoped = await runOne(task, true, cfg)
    const unscoped = await runOne(task, false, cfg)
    totals.scopedPass += scoped.passed ? 1 : 0
    totals.unscopedPass += unscoped.passed ? 1 : 0
    totals.scopedTok += scoped.inputTokens + scoped.outputTokens
    totals.unscopedTok += unscoped.inputTokens + unscoped.outputTokens
    const fmt = (o: RunOutcome) =>
      `${o.passed ? 'PASS' : 'fail'} ${String(o.inputTokens + o.outputTokens).padStart(7)}tok ${String(o.toolRounds).padStart(2)}rnd${o.error ? ' ⚠ ' + o.error.slice(0, 40) : ''}`
    rows.push(`${task.name.padEnd(18)}  scoped: ${fmt(scoped)}   |   unscoped: ${fmt(unscoped)}`)
    console.log(rows[rows.length - 1])
  }

  const n = TASKS.length
  console.log('\n── Summary ─────────────────────────────────────────────')
  console.log(`scoped   : ${totals.scopedPass}/${n} passed · ${totals.scopedTok} tokens total`)
  console.log(`unscoped : ${totals.unscopedPass}/${n} passed · ${totals.unscopedTok} tokens total`)
}

main().catch((err) => {
  console.error('Eval failed:', err)
  process.exitCode = 1
})
