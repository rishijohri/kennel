import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { store } from '../services/store'
import { startAgenticRun, observeRuns } from './run-manager'
import type { AgentPersona, CanvasNode, Project, ProviderConfig } from '@shared/types'

/**
 * THE GUARANTEE, end to end: a real agentic run whose model writes a STUB and
 * self-reports `outcome:"done"` is marked `unverified` by the harness — because
 * the harness runs the acceptance check itself and it fails. The model's claim of
 * success cannot override the harness verdict. The mirror case (real code that
 * passes the check) is marked `done`. This exercises the actual startAgenticRun →
 * verify → finalizeNode path, not a mock of it.
 */

// ── A fake model that writes whatever content the test tells it to, then claims done ──
function startModelServer(fileContent: string): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  let round = 0
  const server = createServer((req, res) => {
    if (!req.url?.includes('/chat/completions')) return res.writeHead(404).end()
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const first = round === 0
      round += 1
      const message = first
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/thing.ts', content: fileContent }) }
              }
            ]
          }
        : {
            role: 'assistant',
            // The model insists it succeeded — the harness must not believe it.
            content: 'Implemented add(). All good.\n\n===DIGEST===\n{"outcome":"done","keyFindings":["implemented add"]}'
          }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: `c-${round}`,
          object: 'chat.completion',
          created: 1,
          model: 'fake',
          choices: [{ index: 0, message, finish_reason: first ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5 }
        })
      )
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ server, port, close: () => new Promise<void>((r) => server.close(() => r())) })
    })
  })
}

let repo: string
let rootId: string
const PERSONA_ID = 'p-verify'
const PROVIDER_ID = 'prov-verify'

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
}

/** Wait for a node's run to reach a terminal event. */
function awaitNode(nodeId: string): Promise<void> {
  return new Promise((resolve) => {
    const off = observeRuns((e) => {
      if (e.nodeId === nodeId && (e.type === 'done' || e.type === 'error')) {
        off()
        resolve()
      }
    })
  })
}

before(() => {
  repo = mkdtempSync(join(tmpdir(), 'kennel-gate-'))
  git('init')
  git('config', 'user.email', 't@t.dev')
  git('config', 'user.name', 'T')
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }))
  writeFileSync(join(repo, 'src', 'thing.ts'), '// implement add here\n')
  git('add', '-A')
  git('commit', '-m', 'init')
  const head = git('rev-parse', 'HEAD')

  rootId = 'root-verify'
  const rootNode: CanvasNode = {
    id: rootId,
    parentId: null,
    commit: head,
    title: 'root',
    kind: 'root',
    status: 'idle',
    createdAt: 1,
    position: { x: 0, y: 0 }
  }
  const project: Project = {
    id: 'proj-verify',
    name: 'fixture',
    path: repo,
    rootNodeId: rootId,
    activeNodeId: rootId,
    createdAt: 1
  }
  store.addProject(project, [rootNode])

  const provider: Omit<ProviderConfig, 'hasKey'> = {
    id: PROVIDER_ID,
    name: 'fake',
    kind: 'openai-compatible',
    baseUrl: '' // set per test to the running fake server
  }
  store.upsertProvider(provider)

  const persona: AgentPersona = {
    id: PERSONA_ID,
    name: 'Coder',
    emoji: '🔧',
    color: '#7c6cff',
    providerId: PROVIDER_ID,
    model: 'fake',
    systemPrompt: 'You write code.',
    permissions: { canEditFiles: true, canRunBash: false, canEditCoreMemory: false, canSearchWeb: false, canUseMcp: false },
    effort: 'low'
  }
  store.upsertPersona(persona)
})

after(() => rmSync(repo, { recursive: true, force: true }))

beforeEach(() => {
  // Reset the working tree + point the checked-out node back to root so each run
  // branches cleanly from the initial commit.
  execFileSync('git', ['checkout', '--force', git('rev-parse', 'HEAD')], { cwd: repo, stdio: 'ignore' })
  store.setActiveNode(rootId)
})

// The acceptance check: the real implementation must contain `return a + b`.
const ACCEPT = [{ command: "grep -q 'return a + b' src/thing.ts" }]

describe('verification gate (end to end, real run)', () => {
  test('a STUB that fails the check is marked UNVERIFIED even though the model claims done', async () => {
    const srv = await startModelServer('export function add(a: number, b: number) {\n  return 0 // TODO: implement\n}\n')
    store.upsertProvider({ id: PROVIDER_ID, name: 'fake', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${srv.port}/v1` })
    try {
      const { nodeId } = await startAgenticRun({
        parentNodeId: rootId,
        personaId: PERSONA_ID,
        prompt: 'Implement add(a, b) to return a + b in src/thing.ts.',
        position: { x: 1, y: 1 },
        taskSpec: { focusPaths: ['src/**'], acceptChecks: ACCEPT }
      })
      await awaitNode(nodeId)

      const node = store.getNode(nodeId)!
      // The model said done; the harness says otherwise.
      assert.equal(node.status, 'unverified')
      assert.equal(node.verification?.status, 'failed')
      // The digest outcome is forced to 'partial' — the model's "done" is discarded.
      assert.equal(node.digest?.outcome, 'partial')
      // The failing check + stub smell are recorded for the next step.
      assert.ok(node.digest?.keyFindings?.some((f) => /FAILED/.test(f)))
      assert.ok(node.digest?.keyFindings?.some((f) => /stub|TODO|placeholder/i.test(f)))
    } finally {
      await srv.close()
    }
  })

  test('REAL code that passes the check is marked DONE', async () => {
    const srv = await startModelServer('export function add(a: number, b: number) {\n  return a + b\n}\n')
    store.upsertProvider({ id: PROVIDER_ID, name: 'fake', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${srv.port}/v1` })
    try {
      const { nodeId } = await startAgenticRun({
        parentNodeId: rootId,
        personaId: PERSONA_ID,
        prompt: 'Implement add(a, b) to return a + b in src/thing.ts.',
        position: { x: 1, y: 1 },
        taskSpec: { focusPaths: ['src/**'], acceptChecks: ACCEPT }
      })
      await awaitNode(nodeId)

      const node = store.getNode(nodeId)!
      assert.equal(node.status, 'done')
      assert.equal(node.verification?.status, 'passed')
      assert.equal(node.digest?.outcome, 'done')
    } finally {
      await srv.close()
    }
  })
})
