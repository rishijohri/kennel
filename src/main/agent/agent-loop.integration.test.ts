import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runOpenAIAgent } from './provider-openai'
import { buildToolset, executeTool, type ToolContext } from './tools'
import type { Permissions } from '@shared/types'

/**
 * END-TO-END proof of the SLM-on-large-codebase mission.
 *
 * This runs the REAL agent loop (runOpenAIAgent) against a REAL filesystem, with
 * a scriptable fake OpenAI-compatible server that behaves like llama.cpp: it
 * enforces a fixed context window (n_ctx) and rejects any prompt that exceeds it,
 * exactly as a local server does. The "model" drives a long task — reading many
 * large files one after another — that would overflow the window if the transcript
 * were left to grow unmanaged.
 *
 * The mission claim being validated: a small model with a small context window can
 * complete a long, many-round task on a large codebase because Kennel keeps the
 * transcript inside the window (proactively fits it, and compacts-and-retries on
 * overflow) instead of dying.
 */

// ── Scriptable fake llama.cpp-style server ───────────────────────────────────

/** Same content-based token estimate the loop budgets against, so the window
 *  the server enforces is the window the loop targets — the test is deterministic. */
function estimateReqTokens(messages: any[]): number {
  let chars = 0
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length
    if (Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) chars += (c.function?.arguments?.length ?? 0) + (c.function?.name?.length ?? 0)
    }
  }
  return Math.ceil(chars / 4)
}

interface FakeServer {
  server: Server
  port: number
  /** The largest prompt (in estimated tokens) the loop ever sent. */
  maxPromptTokens: () => number
  /** How many requests the server rejected for exceeding n_ctx. */
  overflowCount: () => number
  /** How many read_file tool calls the model issued. */
  readRounds: () => number
  close: () => Promise<void>
}

/**
 * Starts a fake chat-completions server. The scripted model asks to read
 * `filesToRead` in order (one per turn), then answers "DONE". Any request whose
 * estimated prompt exceeds `nCtx` is rejected 400 with a llama.cpp-style message.
 */
function startFakeServer(opts: { nCtx: number; filesToRead: string[] }): Promise<FakeServer> {
  let maxPrompt = 0
  let overflows = 0
  let round = 0

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const parsed = JSON.parse(body)
      const promptTokens = estimateReqTokens(parsed.messages ?? [])
      maxPrompt = Math.max(maxPrompt, promptTokens)

      if (promptTokens > opts.nCtx) {
        overflows += 1
        res.writeHead(400, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: {
              message: `the request exceeds the available context size. try increasing the context size (n_ctx=${opts.nCtx}); prompt is too long`,
              type: 'invalid_request_error',
              code: 'context_length_exceeded'
            }
          })
        )
        return
      }

      // How many read_file results are already in this transcript tells us how far
      // along the task is (robust to the loop having evicted older ones — we key
      // the script off the server-side round counter instead).
      const answered = round < opts.filesToRead.length
      const message = answered
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `call_${round}`,
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ path: opts.filesToRead[round] }) }
              }
            ]
          }
        : { role: 'assistant', content: `DONE: processed ${opts.filesToRead.length} files` }
      round += 1

      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: `chatcmpl-${round}`,
          object: 'chat.completion',
          created: 1_700_000_000,
          model: parsed.model ?? 'fake',
          choices: [
            { index: 0, message, finish_reason: answered ? 'tool_calls' : 'stop', logprobs: null }
          ],
          usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 }
        })
      )
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        server,
        port,
        maxPromptTokens: () => maxPrompt,
        overflowCount: () => overflows,
        readRounds: () => round,
        close: () => new Promise<void>((r) => server.close(() => r()))
      })
    })
  })
}

// ── Fixture: a repo whose files are big enough that reading many overflows 8k ──

const PERMS: Permissions = {
  canEditFiles: false,
  canRunBash: false,
  canSearchWeb: false,
  canUseMcp: false,
  canEditCoreMemory: false
}

let repoDir: string
const FILE_COUNT = 14
const files: string[] = []

before(() => {
  repoDir = mkdtempSync(join(tmpdir(), 'kennel-agent-e2e-'))
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  // Each file ≈ 4000 chars (≈ 1000 tokens) across short lines, so reading ~7 of
  // them (≈ 7k tokens) approaches an 8k window and reading all 14 would blow it.
  for (let i = 0; i < FILE_COUNT; i++) {
    const rel = `src/module${i}.ts`
    const line = `export const value${i} = ${i}; // padding padding padding padding padding padding`
    writeFileSync(join(repoDir, rel), (line + '\n').repeat(50), 'utf8')
    files.push(rel)
  }
})

after(() => {
  rmSync(repoDir, { recursive: true, force: true })
})

function toolCtx(): ToolContext {
  return { cwd: repoDir, permissions: PERMS, signal: new AbortController().signal }
}

const N_CTX = 8192

describe('agent loop under a fixed context window (mission proof)', () => {
  test('WITH context management: long multi-file run stays inside the window and completes', async () => {
    const fake = await startFakeServer({ nCtx: N_CTX, filesToRead: files })
    try {
      const ctx = toolCtx()
      const result = await runOpenAIAgent({
        apiKey: 'test',
        baseUrl: `http://127.0.0.1:${fake.port}/v1`,
        model: 'fake-slm',
        systemPrompt: 'You are a coding agent. Read each file you are asked to.',
        userPrompt: 'Process every module in src/.',
        effort: 'low',
        tools: buildToolset(PERMS),
        execute: (name, input) => executeTool(name, input, ctx),
        emit: () => {},
        signal: ctx.signal,
        contextBudget: N_CTX,
        maxIterations: 40
      })

      // 1. The task actually finished (the model reached its DONE answer).
      assert.match(result.finalText, /DONE: processed 14 files/)
      // 2. All 14 read rounds happened — the run did NOT stop short.
      assert.equal(fake.readRounds(), FILE_COUNT + 1) // +1 final answer turn
      // 3. THE MISSION CLAIM: the loop never sent a prompt bigger than the window,
      //    so a small local server would never have rejected it.
      assert.ok(
        fake.maxPromptTokens() <= N_CTX,
        `max prompt ${fake.maxPromptTokens()} must stay within n_ctx ${N_CTX}`
      )
      // 4. Proactive fitting means ZERO overflow round-trips were needed.
      assert.equal(fake.overflowCount(), 0)
      // 5. Usage was captured across the whole run.
      assert.ok((result.usage?.inputTokens ?? 0) > 0)
    } finally {
      await fake.close()
    }
  })

  test('WITHOUT proactive budget: overflow happens but the loop recovers and still completes', async () => {
    const fake = await startFakeServer({ nCtx: N_CTX, filesToRead: files })
    try {
      const ctx = toolCtx()
      const result = await runOpenAIAgent({
        apiKey: 'test',
        baseUrl: `http://127.0.0.1:${fake.port}/v1`,
        model: 'fake-slm',
        systemPrompt: 'You are a coding agent. Read each file you are asked to.',
        userPrompt: 'Process every module in src/.',
        effort: 'low',
        tools: buildToolset(PERMS),
        execute: (name, input) => executeTool(name, input, ctx),
        emit: () => {},
        signal: ctx.signal,
        // contextBudget intentionally unset: no proactive fitting, only the
        // reactive compact-and-retry safety net.
        maxIterations: 40
      })

      // The window WAS exceeded at least once (proving the scenario is real)…
      assert.ok(fake.overflowCount() >= 1, 'expected the unmanaged transcript to overflow the window')
      // …yet the run still finished, because reactive compaction recovered it.
      assert.match(result.finalText, /DONE: processed 14 files/)
    } finally {
      await fake.close()
    }
  })
})
