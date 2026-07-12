import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { resolve, sep } from 'node:path'
import type {
  CanvasNode,
  CreateAgenticRunInput,
  CreateDeterministicRunInput,
  NodeDigest,
  NodeUsage,
  ResultStateKind,
  ResultStateRule,
  RunEvent,
  RunProcessInput,
  TaskSpec,
  Verification
} from '@shared/types'
import { store } from '../services/store'
import { currentContextSize, LOCAL_PROVIDER_ID } from '../services/local-llm'
import { sendRunEvent, sendState } from '../services/broadcast'
import { recordRunEvent } from '../services/activity-log'
import { ingestNode } from '../services/knowledge'
import {
  changedFiles,
  checkoutCommit,
  commitState,
  diff,
  diffStat,
  kennelTrailers,
  pinNode
} from '../services/git'
import {
  addedLinesOfDiff,
  defaultAcceptChecks,
  deriveAgenticStatus,
  outcomeForStatus,
  runAcceptChecks,
  stubSmell
} from './verify'
import { buildToolset, executeTool, type ToolContext } from './tools'
import { fileOutline, repoTree } from '../services/repo-map'
import { getMcpToolDefs } from '../services/mcp'
import { runWithProvider } from './provider-runner'
import { applyInputs, inferResult, type ExecutionResult } from './result-infer'
import type { AgentStreamEvent } from './provider-types'

/** Rules for ad-hoc deterministic commands (no process template). */
const DEFAULT_RULES: ResultStateRule[] = [
  { state: 'success', kind: 'success', when: 'exit-zero' },
  { state: 'failed', kind: 'failure', when: 'exit-nonzero' },
  { state: 'failed to start', kind: 'failure', when: 'spawn-error' }
]

const active = new Map<string, AbortController>()

/** A run mutates the single working tree, so only one may proceed at a time. */
export function isBusy(): boolean {
  return active.size > 0
}

export function cancelRun(runId: string): void {
  active.get(runId)?.abort()
}

// ── Live deterministic-node monitoring ───────────────────────────────────────
// So an orchestrator (the Walker) can watch a long deterministic step's output
// as it streams, decide if it's going wrong, and stop it mid-run.

interface LiveNode {
  runId: string
  output: string
  done: boolean
}
const liveNodes = new Map<string, LiveNode>()
const LIVE_CAP = 40

/** Begin tracking a deterministic node's live output (prunes the oldest). */
function trackLiveNode(nodeId: string, runId: string): void {
  liveNodes.set(nodeId, { runId, output: '', done: false })
  while (liveNodes.size > LIVE_CAP) {
    const oldest = liveNodes.keys().next().value
    if (oldest === undefined) break
    liveNodes.delete(oldest)
  }
}

/** The tail of a node's output + whether it is still running. Null if unknown. */
export function peekNodeOutput(
  nodeId: string,
  tailChars = 4000
): { running: boolean; output: string } | null {
  const ln = liveNodes.get(nodeId)
  if (!ln) return null
  const out = ln.output.length > tailChars ? '…' + ln.output.slice(-tailChars) : ln.output
  return { running: !ln.done, output: out }
}

/** Abort a running deterministic node by its node id. Returns whether it stopped. */
export function stopNode(nodeId: string): boolean {
  const ln = liveNodes.get(nodeId)
  if (!ln || ln.done) return false
  active.get(ln.runId)?.abort()
  return true
}

/** Resolve once a node's run finishes (or the signal aborts). */
export function awaitNodeDone(nodeId: string, signal: AbortSignal): Promise<void> {
  const ln = liveNodes.get(nodeId)
  if (!ln || ln.done) return Promise.resolve()
  return new Promise((resolve) => {
    let off = () => {}
    const settle = () => {
      off()
      signal.removeEventListener('abort', settle)
      resolve()
    }
    off = observeRuns((e) => {
      if (e.nodeId === nodeId && (e.type === 'done' || e.type === 'error')) settle()
    })
    if (signal.aborted) settle()
    else signal.addEventListener('abort', settle)
  })
}

/** Hold the single working tree under a token (e.g. a running Park workflow) so
 *  `isBusy()` is true and the main canvas can't run concurrently. */
export function holdWorkingTree(token: string, controller: AbortController): void {
  active.set(token, controller)
}

export function releaseWorkingTree(token: string): void {
  active.delete(token)
}

// ── In-process run observers ─────────────────────────────────────────────────
// The Walker orchestrator runs in the same process and needs to await a node's
// completion and read its full activity. Every run event is mirrored to any
// in-process observers in addition to being broadcast to the renderer.

export type RunObserver = (e: RunEvent) => void
const observers = new Set<RunObserver>()

/** Subscribe to all run events in-process. Returns an unsubscribe function. */
export function observeRuns(fn: RunObserver): () => void {
  observers.add(fn)
  return () => observers.delete(fn)
}

function emit(e: RunEvent): void {
  sendRunEvent(e)
  recordRunEvent(e) // persist to disk so the node's activity survives restart
  for (const o of observers) {
    try {
      o(e)
    } catch {
      // An observer must never break the run loop.
    }
  }
}

function summarize(text: string, fallback: string): string {
  // Never let a leading ===DIGEST=== block become the summary (a model may emit
  // the digest before any prose) — summarize the human text before the marker.
  const human = text.split('===DIGEST===')[0]
  const firstLine = human.split('\n').find((l) => l.trim().length > 0)?.trim() ?? ''
  const s = firstLine || fallback
  return s.length > 140 ? s.slice(0, 140) + '…' : s
}

/**
 * Walk up the parent chain from `parentId` and return the NEAREST ancestor's
 * instructions (set by an Instructor node). The closest Instructor wins, so a
 * deeper Instructor node overrides a shallower one for its sub-branch.
 */
export function nearestInstructions(parentId: string | null): string | undefined {
  let cur = parentId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const n = store.getNode(cur)
    if (!n) break
    const text = n.instructions?.trim()
    if (text) return text
    cur = n.parentId
  }
  return undefined
}

// ── Focused-task contract (TaskSpec): frame + hard file scope + inheritance ──

/** Nearest ancestor's TaskSpec (walking up parents), so a subtree shares one
 *  scope/goal without re-specifying — mirrors nearestInstructions. */
function nearestTaskSpec(parentId: string | null): TaskSpec | undefined {
  let cur = parentId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const n = store.getNode(cur)
    if (!n) break
    if (n.taskSpec) return n.taskSpec
    cur = n.parentId
  }
  return undefined
}

/** Merge this spawn's spec over the inherited one. Goal, workdir and focusPaths
 *  inherit when this spawn omits them, but a spawn that DOES set them replaces the
 *  inherited value (last-writer-wins — the Walker is told to keep child scopes
 *  within the parent's). out-of-scope denies, by contrast, ACCUMULATE down the
 *  tree: a child can never un-forbid what an ancestor put off-limits. Returns
 *  undefined when neither side carries anything. */
function mergeTaskSpec(inherited?: TaskSpec, own?: TaskSpec): TaskSpec | undefined {
  if (!inherited && !own) return undefined
  const deny = [...(inherited?.outOfScope ?? []), ...(own?.outOfScope ?? [])]
  const merged: TaskSpec = {
    goal: own?.goal ?? inherited?.goal,
    workdir: own?.workdir ?? inherited?.workdir,
    focusPaths: own?.focusPaths ?? inherited?.focusPaths,
    outOfScope: deny.length ? [...new Set(deny)] : undefined,
    accept: own?.accept,
    // Acceptance checks are per-step (this step's own), like `accept` — a child
    // declares its own; they don't inherit from an ancestor.
    acceptChecks: own?.acceptChecks,
    priorContext: own?.priorContext
  }
  return merged
}

/** Expand glob entries so a bare path also covers its contents: "src/auth" →
 *  ["src/auth", "src/auth/**"]. Strips trailing slashes; leaves real globs
 *  untouched. Without this, a directory entry would match only the dir node and
 *  none of its files (so a focus dir = nothing editable, a deny dir = no protection). */
function normalizeGlobs(entries: string[] | undefined): string[] | undefined {
  if (!entries?.length) return undefined
  const out: string[] = []
  for (const raw of entries) {
    const e = raw.replace(/\/+$/, '').trim()
    if (!e) continue
    out.push(e)
    if (!/[*?{}[\]]/.test(e)) out.push(`${e}/**`) // bare path → also its contents
  }
  return out.length ? [...new Set(out)] : undefined
}

/** Translate a TaskSpec into the tool-context scope. cwd stays the project root
 *  (paths stay root-relative; build/test work); edits are hard-gated by
 *  writeGlobs/denyGlobs, and a `workdir` additionally narrows the SEARCH surface
 *  (searchRoot) so a small model isn't flooded with whole-repo matches. Explicit
 *  reads (read_file/list_dir) stay repo-wide for cross-file understanding.
 *  No spec ⇒ no scope ⇒ unchanged whole-repo behavior. */
function scopeForSpec(
  projectPath: string,
  spec: TaskSpec | undefined
): Pick<ToolContext, 'scopeRoot' | 'searchRoot' | 'writeGlobs' | 'denyGlobs'> {
  if (!spec) return { scopeRoot: projectPath }
  const focus = normalizeGlobs(spec.focusPaths)
  const wd = (spec.workdir ?? '.').trim()
  // Resolve + contain the workdir to the project root (never escape).
  const resolved = wd && wd !== '.' ? resolve(projectPath, wd) : projectPath
  const contained = resolved === projectPath || resolved.startsWith(projectPath + sep)
  const workdirGlobs = contained && resolved !== projectPath ? normalizeGlobs([wd]) : undefined
  return {
    scopeRoot: projectPath,
    searchRoot: contained && resolved !== projectPath ? resolved : undefined,
    // Writable set: explicit focusPaths if given, else the whole workdir (if any).
    writeGlobs: focus ?? workdirGlobs,
    denyGlobs: normalizeGlobs(spec.outOfScope)
  }
}

/** A delimited, authoritative TASK SCOPE block. The node's `prompt` is YOUR STEP
 *  (sent as the user message); this frames + bounds it. */
const TASK_SPEC_BLOCK = (s: TaskSpec): string => {
  const lines: string[] = []
  if (s.goal?.trim())
    lines.push(`OVERALL GOAL (context only — do NOT try to finish all of it here): ${s.goal.trim()}`)
  if (s.accept?.length) lines.push(`DONE WHEN:\n${s.accept.map((a) => `  - ${a}`).join('\n')}`)
  const wd = s.workdir?.trim()
  if (wd && wd !== '.') lines.push(`WORKING AREA: ${wd}/ (focus here; the rest of the repo is context)`)
  if (s.focusPaths?.length)
    lines.push(
      `FILES YOU MAY EDIT: ${s.focusPaths.join(', ')} — changes to any other file are BLOCKED. ` +
        `This holds for the file tools AND run_bash: any out-of-scope file a shell command touches is automatically reverted.`
    )
  if (s.outOfScope?.length) lines.push(`DO NOT TOUCH: ${s.outOfScope.join(', ')}`)
  if (s.priorContext?.trim()) lines.push(`FROM EARLIER STEPS: ${s.priorContext.trim()}`)
  if (!lines.length) return ''
  return (
    `\n\nTASK SCOPE — you are ONE focused step in a larger plan; stay strictly within it. ` +
    `If you genuinely need something out of scope, do NOT force it: stop and end your ` +
    `summary with a ===DIGEST=== block whose outcome is "blocked" and blockedOn names what you need.\n` +
    lines.join('\n') +
    `\n`
  )
}

/** Extract the FIRST balanced {...} JSON object from `text` (brace-matched,
 *  string-aware), so trailing prose or a closing code-fence after it doesn't
 *  break JSON.parse. */
function firstJsonObject(text: string): string | undefined {
  const start = text.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1)
  }
  return undefined
}

/** Pull a trailing ===DIGEST=== JSON block into a NodeDigest. Tolerant: a missing
 *  or malformed block just yields undefined (the one-line summary still stands),
 *  so a weak model never breaks the node. */
function parseDigest(finalText: string): NodeDigest | undefined {
  const marker = '===DIGEST==='
  const idx = finalText.lastIndexOf(marker)
  if (idx < 0) return undefined
  const json = firstJsonObject(finalText.slice(idx + marker.length))
  if (!json) return undefined
  try {
    const v = JSON.parse(json)
    if (!v || typeof v !== 'object') return undefined
    const outcome =
      v.outcome === 'done' || v.outcome === 'blocked' || v.outcome === 'partial' ? v.outcome : 'done'
    const strArr = (x: unknown): string[] | undefined =>
      Array.isArray(x) ? x.map(String).filter(Boolean).slice(0, 50) : undefined
    return {
      outcome,
      filesTouched: strArr(v.filesTouched),
      blockedOn: typeof v.blockedOn === 'string' ? v.blockedOn.slice(0, 500) : undefined,
      keyFindings: strArr(v.keyFindings)
    }
  } catch {
    return undefined
  }
}

/**
 * A compact, deterministic ORIENTATION block for a scoped (Walker-spawned) run:
 * the shape of the files the step may edit plus what's in its working area, read
 * from the parent commit's tree. A small model then starts oriented instead of
 * spending its first tool calls — and scarce context — re-discovering structure
 * on a large repo. Bounded hard so it can't crowd a small window; everything here
 * is git-derived (certain) and the model is told to verify with tools regardless.
 */
async function buildOrientationBlock(
  projectPath: string,
  parentCommit: string,
  spec: TaskSpec
): Promise<string> {
  const parts: string[] = []

  // Concrete (non-glob) focus files: show their symbol outlines.
  const focusFiles = (spec.focusPaths ?? []).filter((p) => !/[*?{}[\]]/.test(p)).slice(0, 6)
  for (const rel of focusFiles) {
    const o = await fileOutline(projectPath, parentCommit, rel)
    if (o.missing) continue
    if (o.symbols.length) {
      const syms = o.symbols
        .slice(0, 12)
        .map((s) => `${s.line}:${s.kind ? s.kind + ' ' : ''}${s.name}`)
        .join(', ')
      parts.push(`${rel} (${o.lines} lines) — ${syms}${o.symbols.length > 12 ? ', …' : ''}`)
    } else {
      parts.push(`${rel} (${o.lines} lines)`)
    }
  }

  // Working-area listing (immediate contents) so it knows what's around.
  const wd = (spec.workdir ?? '.').trim()
  if (wd && wd !== '.') {
    const t = await repoTree(projectPath, parentCommit, wd)
    const dirs = t.dirs.slice(0, 12).map((d) => d.name + '/')
    const files = t.files.slice(0, 20).map((f) => f.name)
    const listing = [...dirs, ...files].join('  ')
    if (listing) parts.push(`WORKING AREA ${wd}/ contains: ${listing}${t.truncated ? '  …' : ''}`)
  }

  if (!parts.length) return ''
  let block =
    `\n\nORIENTATION (current codebase state — verify with tools before relying on it):\n` +
    parts.map((p) => `  ${p}`).join('\n') +
    `\n`
  const MAX = 1600
  if (block.length > MAX) block = block.slice(0, MAX) + '\n  …(orientation truncated)\n'
  return block
}

/** A clearly-delimited, authoritative instructions block for the system prompt. */
const INSTRUCTIONS_BLOCK = (text: string) =>
  `\n\nACTIVE INSTRUCTIONS — set by an Instructor node above you in the graph. ` +
  `Treat these as binding direction for this task; follow them exactly:\n${text}\n`

const SYSTEM_PREAMBLE = (projectName: string) =>
  `You are an autonomous coding agent operating inside Kennel, a node-based IDE.\n` +
  `The project "${projectName}" is checked out in your working directory.\n` +
  `Tool file paths MUST be relative to the project root, with NO leading project-folder name and NO absolute prefix. ` +
  `Use "src/index.ts" — NOT "${projectName}/src/index.ts" and NOT "/Users/.../${projectName}/src/index.ts". Use "." for the root directory.\n` +
  `Use your tools to inspect and modify the codebase to accomplish the user's request. Work carefully and verify when you can.\n` +
  `The protected core memory lives in KENNEL.md and the .kennel/ directory — only modify it if explicitly permitted.\n` +
  `IMPORTANT: after you finish, the harness independently runs acceptance checks (e.g. typecheck / build / the declared test command) against your changes. Your work is marked "done" ONLY if they pass — otherwise it is flagged "unverified". So write REAL, working code: make it compile and function, run the relevant checks yourself before finishing, and never leave stubs, TODOs, placeholder returns, or fake tests — they will be caught.\n` +
  `When you are finished, end with a concise summary of what you changed.\n\n`

/** Asks the model to end with a machine-readable digest. Appended ONLY to
 *  orchestrated (TaskSpec) runs — never to plain user-driven runs, so a raw JSON
 *  block doesn't leak into an ordinary node's output. */
const DIGEST_INSTRUCTION =
  `\nWhen done, append a final line "===DIGEST===" followed by ONE compact JSON object: ` +
  `{"outcome":"done"|"blocked"|"partial",` +
  `"keyFindings":["short notes worth carrying forward"],"blockedOn":"only if blocked: what you needed"}. ` +
  `The orchestrator uses this to plan the next step — keep it accurate and small, and put it LAST. ` +
  `(Do NOT list the files you changed — Kennel records those from git automatically.)\n`

// ── Agentic run ──────────────────────────────────────────────────────────────

export async function startAgenticRun(
  input: CreateAgenticRunInput
): Promise<{ runId: string; nodeId: string }> {
  const project = store.getProject()
  if (!project) throw new Error('No project is open.')
  const parent = store.getNode(input.parentNodeId)
  if (!parent) throw new Error('Parent node not found.')
  const persona = store.getPersona(input.personaId)
  if (!persona) throw new Error('Persona not found.')
  const provider = store.getProvider(persona.providerId)
  if (!provider) throw new Error('This persona has no provider configured.')
  const apiKey = store.getApiKey(persona.providerId) ?? ''
  // openai-compatible may be keyless; Vertex may use project+location instead of a key.
  const vertexWithAdc =
    provider.kind === 'google-vertex' && Boolean(provider.project) && Boolean(provider.location)
  // Copilot is keyless — auth is the CLI's own OAuth (checked at run time).
  const keyOptional =
    provider.kind === 'openai-compatible' || vertexWithAdc || provider.kind === 'copilot'
  if (!keyOptional && !apiKey) {
    throw new Error(`No API key set for provider "${provider.name}".`)
  }
  if (isBusy()) throw new Error('A run is already in progress. Wait for it to finish.')

  // Focused-task contract: this spawn's spec merged over the nearest ancestor's
  // (scope/goal inherit, denies accumulate). Drives the prompt frame + hard file
  // scope below. Undefined ⇒ whole repo, unchanged behavior.
  const spec = mergeTaskSpec(nearestTaskSpec(parent.id), input.taskSpec)
  const scope = scopeForSpec(project.path, spec)

  const runId = randomUUID()
  const nodeId = randomUUID()
  const controller = new AbortController()
  active.set(runId, controller)

  const node: CanvasNode = {
    id: nodeId,
    parentId: parent.id,
    commit: parent.commit,
    title: persona.name,
    kind: 'agentic',
    status: 'running',
    personaId: persona.id,
    prompt: input.prompt,
    createdAt: Date.now(),
    position: input.position,
    origin: input.origin,
    originChatId: input.originChatId,
    ...(spec ? { taskSpec: spec } : {})
  }
  store.upsertNode(node)
  sendState(store.getState())
  emit({ runId, nodeId, type: 'start', at: Date.now() })

  // Run asynchronously; the IPC caller already has the ids.
  void (async () => {
    try {
      emit({ runId, nodeId, type: 'status', text: `Checking out ${parent.title}…` })
      await checkoutCommit(project.path, parent.commit)

      const toolCtx: ToolContext = {
        // cwd stays the project root (paths are root-relative; build/test work);
        // the focused-task boundary is enforced by writeGlobs/denyGlobs in
        // guardWrite, not by narrowing cwd.
        cwd: project.path,
        scopeRoot: scope.scopeRoot,
        searchRoot: scope.searchRoot,
        writeGlobs: scope.writeGlobs,
        denyGlobs: scope.denyGlobs,
        permissions: persona.permissions,
        signal: controller.signal,
        onOutput: (stream, text) => emit({ runId, nodeId, type: 'output', stream, text })
      }
      const tools = [
        ...buildToolset(persona.permissions),
        ...(persona.permissions.canUseMcp ? await getMcpToolDefs() : [])
      ]
      const execute = (name: string, toolInput: unknown) => executeTool(name, toolInput, toolCtx)

      // Attestation: record the shell commands the model actually ran, so a
      // "tested it" claim can be checked against what really executed.
      const commandsRun: string[] = []

      const onEvent = (ev: AgentStreamEvent) => {
        if (ev.type === 'thinking') emit({ runId, nodeId, type: 'thinking', text: ev.text })
        else if (ev.type === 'assistant') emit({ runId, nodeId, type: 'assistant', text: ev.text })
        else if (ev.type === 'status') emit({ runId, nodeId, type: 'status', text: ev.text })
        else if (ev.type === 'tool_call') {
          if (ev.tool === 'run_bash') {
            const cmd = (ev.input as any)?.command
            if (typeof cmd === 'string' && cmd.trim()) commandsRun.push(cmd.trim().slice(0, 300))
          }
          emit({
            runId,
            nodeId,
            type: 'tool_call',
            tool: ev.tool,
            input: ev.input,
            callId: ev.callId
          })
        }
        else if (ev.type === 'tool_result')
          emit({
            runId,
            nodeId,
            type: 'tool_result',
            callId: ev.callId,
            ok: ev.ok,
            preview: ev.preview
          })
      }

      // Inherit the nearest Instructor ancestor's instructions (if any) so every
      // agentic descendant follows the direction set above it.
      const inherited = nearestInstructions(parent.id)

      // Deterministic orientation for scoped runs — the shape of the focus files +
      // working area, so a small model doesn't start blind on a large repo.
      const orientation = spec
        ? await buildOrientationBlock(project.path, parent.commit, spec)
        : ''

      const runOptions = {
        apiKey,
        baseUrl: provider.baseUrl,
        model: persona.model,
        systemPrompt:
          SYSTEM_PREAMBLE(project.name) +
          persona.systemPrompt +
          (inherited ? INSTRUCTIONS_BLOCK(inherited) : '') +
          (spec ? TASK_SPEC_BLOCK(spec) + orientation + DIGEST_INSTRUCTION : ''),
        userPrompt: input.prompt,
        effort: persona.effort,
        // Local models are served with a fixed context window — budget the loop
        // against it so a large-repo run doesn't overflow and die mid-task.
        contextBudget:
          provider.id === LOCAL_PROVIDER_ID ? (currentContextSize() ?? undefined) : undefined,
        tools,
        execute,
        emit: onEvent,
        signal: controller.signal,
        vertex: provider.kind === 'google-vertex',
        project: provider.project,
        location: provider.location,
        // External-engine providers (Copilot) run their own loop in the working
        // tree using their native tools, gated by the persona's permissions +
        // optional per-tool allow/deny. The hard write-gate (writeGlobs) only
        // binds Kennel's own tools, so for Copilot the file scope is conveyed via
        // the TASK SCOPE prompt block; it runs at the project root.
        cwd: project.path,
        permissions: persona.permissions,
        copilotAllow: persona.copilotTools?.allow,
        copilotDeny: persona.copilotTools?.deny
      }

      emit({ runId, nodeId, type: 'status', text: `${persona.name} is working…` })
      const result = await runWithProvider(provider.kind, runOptions)

      // An Instructor's output IS the instruction set for its descendants.
      const produced = persona.isInstructor ? result.finalText.trim().slice(0, 4000) : undefined

      // HARNESS VERIFICATION — run the acceptance checks ourselves, in a fresh
      // process, against the working tree the agent just edited. The model never
      // touches these, so it cannot fake or skip them: a code-changing node earns
      // `done` only if they pass. Explicit checks win; otherwise auto-derive one
      // (typecheck/build) from the project so non-compiling/stub code is caught.
      //
      // TRUST BOUNDARY: explicit checks are chosen by the ORCHESTRATOR model
      // (accept_command) and defaults come from the repo's own manifest — both
      // run unsandboxed here, deliberately, so no-shell personas still get
      // verified (see verification-gate.integration.test.ts). That trusts the
      // Walker + the repo the user opened; sandboxing these is a known follow-up.
      const checks = spec?.acceptChecks ?? defaultAcceptChecks(project.path)
      emit({
        runId,
        nodeId,
        type: 'status',
        text: checks.length ? `Verifying: ${checks.map((c) => c.command).join(', ')}` : 'No acceptance checks to run'
      })
      const verification: Verification = await runAcceptChecks(
        project.path,
        checks,
        controller.signal,
        Date.now()
      )

      await finalizeNode(runId, nodeId, parent.commit, project.path, {
        message: `kennel(${persona.name}): ${input.prompt.slice(0, 72)}`,
        summary: summarize(result.finalText, `${persona.name} ran`),
        status: 'done',
        instructions: produced,
        digest: parseDigest(result.finalText),
        usage: normalizeUsage(result.usage),
        verification,
        commandsRun,
        verify: true
      })
    } catch (err: any) {
      await finalizeError(runId, nodeId, parent.commit, project.path, err)
    } finally {
      active.delete(runId)
    }
  })()

  return { runId, nodeId }
}

// ── Deterministic run ────────────────────────────────────────────────────────

export async function startDeterministicRun(
  input: CreateDeterministicRunInput
): Promise<{ runId: string; nodeId: string }> {
  const project = store.getProject()
  if (!project) throw new Error('No project is open.')
  const parent = store.getNode(input.parentNodeId)
  if (!parent) throw new Error('Parent node not found.')
  if (isBusy()) throw new Error('A run is already in progress. Wait for it to finish.')

  // Register the quick command as a reusable canvas process (deduped by command)
  // so every deterministic node is registry-backed and listed in the sidebar.
  const proc = store.findOrCreateCommandProcess('canvas', input.title, input.command)
  const rules = proc?.resultRules.length ? proc.resultRules : DEFAULT_RULES

  const runId = randomUUID()
  const nodeId = randomUUID()
  const controller = new AbortController()
  active.set(runId, controller)
  trackLiveNode(nodeId, runId)

  const node: CanvasNode = {
    id: nodeId,
    parentId: parent.id,
    commit: parent.commit,
    title: proc?.name || input.title || 'Task',
    kind: 'deterministic',
    status: 'running',
    command: input.command,
    processId: proc?.id,
    createdAt: Date.now(),
    position: input.position,
    origin: input.origin,
    originChatId: input.originChatId
  }
  store.upsertNode(node)
  sendState(store.getState())
  emit({ runId, nodeId, type: 'start', at: Date.now() })

  void (async () => {
    try {
      emit({ runId, nodeId, type: 'status', text: `Checking out ${parent.title}…` })
      await checkoutCommit(project.path, parent.commit)
      emit({ runId, nodeId, type: 'status', text: `$ ${input.command}` })

      const exec = await runShellCapture(runId, nodeId, input.command, project.path, controller)
      const inferred = inferResult(rules, exec)

      await finalizeNode(runId, nodeId, parent.commit, project.path, {
        message: `kennel(task): ${input.command.slice(0, 72)}`,
        summary: `${inferred.state}: ${input.command}`,
        status: exec.spawnError ? 'error' : 'done',
        resultState: inferred.state,
        resultStateKind: inferred.kind
      })
    } catch (err: any) {
      await finalizeError(runId, nodeId, parent.commit, project.path, err)
    } finally {
      active.delete(runId)
    }
  })()

  return { runId, nodeId }
}

// ── Deterministic process run (reusable, parameterized) ──────────────────────

export async function startProcessRun(
  input: RunProcessInput
): Promise<{ runId: string; nodeId: string }> {
  const project = store.getProject()
  if (!project) throw new Error('No project is open.')
  const parent = store.getNode(input.parentNodeId)
  if (!parent) throw new Error('Parent node not found.')
  const process = store.getProcess(input.processId)
  if (!process) throw new Error('Deterministic process not found.')
  if (isBusy()) throw new Error('A run is already in progress. Wait for it to finish.')

  // Resolve inputs (apply defaults) and validate required ones.
  const inputs: Record<string, string> = {}
  for (const inp of process.inputs) {
    const provided = input.inputs[inp.name]
    const value = provided != null && provided.trim() !== '' ? provided : (inp.default ?? '')
    if (inp.required && !value.trim()) throw new Error(`Missing required input "${inp.name}".`)
    inputs[inp.name] = value
  }
  const command = applyInputs(process.command, inputs)

  const runId = randomUUID()
  const nodeId = randomUUID()
  const controller = new AbortController()
  active.set(runId, controller)
  trackLiveNode(nodeId, runId)

  const node: CanvasNode = {
    id: nodeId,
    parentId: parent.id,
    commit: parent.commit,
    title: process.name,
    kind: 'deterministic',
    status: 'running',
    command,
    processId: process.id,
    inputs,
    createdAt: Date.now(),
    position: input.position,
    origin: input.origin,
    originChatId: input.originChatId
  }
  store.upsertNode(node)
  sendState(store.getState())
  emit({ runId, nodeId, type: 'start', at: Date.now() })

  void (async () => {
    try {
      emit({ runId, nodeId, type: 'status', text: `Checking out ${parent.title}…` })
      await checkoutCommit(project.path, parent.commit)
      emit({ runId, nodeId, type: 'status', text: `$ ${command}` })

      const exec = await runShellCapture(runId, nodeId, command, project.path, controller)
      const inferred = inferResult(process.resultRules, exec)

      await finalizeNode(runId, nodeId, parent.commit, project.path, {
        message: `kennel(${process.name}): ${command.slice(0, 64)}`,
        summary: `${process.name} → ${inferred.state}`,
        status: exec.spawnError ? 'error' : 'done',
        resultState: inferred.state,
        resultStateKind: inferred.kind
      })
    } catch (err: any) {
      await finalizeError(runId, nodeId, parent.commit, project.path, err)
    } finally {
      active.delete(runId)
    }
  })()

  return { runId, nodeId }
}

// ── Shell execution + finalization (commit + node update) ────────────────────

/** Run a shell command, streaming output and capturing the result for inference. */
function runShellCapture(
  runId: string,
  nodeId: string,
  command: string,
  cwd: string,
  controller: AbortController
): Promise<ExecutionResult> {
  return new Promise((resolveP, rejectP) => {
    let output = ''
    let settled = false
    const cap = (t: string) => {
      output += t
      if (output.length > 60_000) output = output.slice(-60_000)
      const ln = liveNodes.get(nodeId)
      if (ln) ln.output = output
    }
    const child = spawn(command, { cwd, shell: true, signal: controller.signal, env: process.env })
    child.stdout.on('data', (d) => {
      const t = d.toString()
      cap(t)
      emit({ runId, nodeId, type: 'output', stream: 'stdout', text: t })
    })
    child.stderr.on('data', (d) => {
      const t = d.toString()
      cap(t)
      emit({ runId, nodeId, type: 'output', stream: 'stderr', text: t })
    })
    child.on('error', (e: any) => {
      if (settled) return
      settled = true
      // A user cancel aborts the spawn — route it as a cancelled run, not a
      // "failed to start" spawn error.
      if (controller.signal.aborted || e?.name === 'AbortError') {
        return rejectP(new Error('Run cancelled.'))
      }
      cap(e.message)
      emit({ runId, nodeId, type: 'output', stream: 'stderr', text: e.message })
      resolveP({ spawnError: true, exitCode: null, output })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (controller.signal.aborted) return rejectP(new Error('Run cancelled.'))
      resolveP({ spawnError: false, exitCode: code ?? null, output })
    })
  })
}

/** Zero-usage is treated as "not reported" — some local servers omit usage, which
 *  is genuine output uncertainty; we simply don't record a usage of {0,0}. */
function normalizeUsage(u: NodeUsage | undefined): NodeUsage | undefined {
  if (!u) return undefined
  return u.inputTokens > 0 || u.outputTokens > 0 ? u : undefined
}

/** Build the node's carry-forward digest with git as ground truth. `filesTouched`
 *  comes from the actual diff (certain) — never from the model's self-report, which
 *  a weak model routinely omits. `outcome` is derived from the FINAL (harness-set)
 *  status, overriding any model claim: a node the harness marked `unverified` can
 *  never carry outcome 'done'. `extraFindings` (failed checks, stub smells) are
 *  merged in so the next step sees them. */
function buildDigest(
  status: CanvasNode['status'],
  gitFiles: string[],
  summary: string,
  modelDigest: NodeDigest | undefined,
  extraFindings: string[]
): NodeDigest {
  const base = modelDigest?.keyFindings ?? (summary ? [summary] : [])
  const keyFindings = [...extraFindings, ...base]
  return {
    outcome: outcomeForStatus(status),
    filesTouched: gitFiles,
    blockedOn: modelDigest?.blockedOn,
    keyFindings: keyFindings.length ? keyFindings : undefined
  }
}

async function finalizeNode(
  runId: string,
  nodeId: string,
  parentCommit: string,
  path: string,
  opts: {
    message: string
    summary: string
    status: CanvasNode['status']
    resultState?: string
    resultStateKind?: ResultStateKind
    /** Instructions an Instructor node established (propagate to descendants). */
    instructions?: string
    /** Structured hand-off parsed from the run's ===DIGEST=== block, if any. */
    digest?: NodeDigest
    /** Token usage this run consumed, when the provider reported it. */
    usage?: NodeUsage
    /** Harness verification verdict (agentic runs). Present ⇒ status is derived
     *  from it + whether the node changed code (the model cannot override it). */
    verification?: Verification
    /** Shell commands the model ran, for attestation. */
    commandsRun?: string[]
    /** Whether to apply the verification-gated status (agentic runs). */
    verify?: boolean
  }
): Promise<void> {
  const ln = liveNodes.get(nodeId)
  if (ln) ln.done = true
  emit({ runId, nodeId, type: 'status', text: 'Committing snapshot…' })
  // Stamp node/run provenance into the commit message so any line of code can be
  // blamed back to the node that wrote it.
  const newCommit = await commitState(path, `${opts.message}\n\n${kennelTrailers(nodeId, runId)}`)
  await pinNode(path, nodeId, newCommit)
  const stat = await diffStat(path, parentCommit, newCommit)
  const files = await changedFiles(path, parentCommit, newCommit)

  // THE GATE: for a code-changing agentic node, `done` is granted only by a
  // passing harness verification — otherwise `unverified`. A node that changed
  // nothing has nothing to verify.
  let status = opts.status
  const extraFindings: string[] = []
  if (opts.verify && opts.verification) {
    status = deriveAgenticStatus(stat.filesChanged, opts.verification)
    if (status === 'unverified') {
      if (opts.verification.status === 'failed') {
        const failed = opts.verification.checks.filter((c) => !c.passed).map((c) => c.command)
        extraFindings.push(`acceptance checks FAILED (${failed.join('; ')}) — not done`)
      } else {
        extraFindings.push('no acceptance checks ran — result is unverified, not confirmed done')
      }
    }
    if (stat.filesChanged > 0) {
      const smells = stubSmell(addedLinesOfDiff(await diff(path, parentCommit, newCommit)))
      if (smells.length) extraFindings.push(`possible stub/placeholder markers in the diff: ${smells.join(', ')}`)
    }
  }
  const digest = buildDigest(status, files, opts.summary, opts.digest, extraFindings)

  store.patchNode(nodeId, {
    commit: newCommit,
    status,
    summary: opts.summary,
    diffStat: stat,
    resultState: opts.resultState,
    resultStateKind: opts.resultStateKind,
    instructions: opts.instructions,
    digest,
    usage: opts.usage,
    verification: opts.verification,
    commandsRun: opts.commandsRun?.length ? opts.commandsRun : undefined
  })
  store.setActiveNode(nodeId)

  const node = store.getNode(nodeId)!
  const detail =
    stat.filesChanged > 0
      ? `${stat.filesChanged} file${stat.filesChanged === 1 ? '' : 's'} changed`
      : 'no file changes'
  emit({ runId, nodeId, type: 'status', text: detail + (files.length ? ` · ${files[0]}` : '') })
  emit({ runId, nodeId, type: 'done', node, at: Date.now() })
  sendState(store.getState())

  // Tier-1 Knowledge ingest: annotate this commit (what changed + why) into the
  // derived .kennel index. Fire-and-forget + self-serializing — never blocks the
  // run and never throws back into it.
  const project = store.getProject()
  if (project) {
    ingestNode({
      project,
      nodeId,
      commit: newCommit,
      parentCommit,
      title: node.title,
      summary: opts.summary,
      digest
    })
  }
}

async function finalizeError(
  runId: string,
  nodeId: string,
  parentCommit: string,
  path: string,
  err: any
): Promise<void> {
  const ln = liveNodes.get(nodeId)
  if (ln) ln.done = true
  const message = err?.message ?? String(err)
  try {
    // Preserve any partial work as a committed (error) node so the DAG stays valid.
    const newCommit = await commitState(
      path,
      `kennel(error): ${message.slice(0, 64)}\n\n${kennelTrailers(nodeId, runId)}`
    )
    await pinNode(path, nodeId, newCommit)
    const stat = await diffStat(path, parentCommit, newCommit)
    store.patchNode(nodeId, { commit: newCommit, status: 'error', error: message, diffStat: stat })
    store.setActiveNode(nodeId)
    // Still annotate the (error) commit so the index records what was attempted.
    const node = store.getNode(nodeId)
    const project = store.getProject()
    if (node && project) {
      ingestNode({
        project,
        nodeId,
        commit: newCommit,
        parentCommit,
        title: node.title,
        errorMessage: message
      })
    }
  } catch {
    store.patchNode(nodeId, { status: 'error', error: message })
  }
  emit({ runId, nodeId, type: 'error', message, at: Date.now() })
  sendState(store.getState())
}
