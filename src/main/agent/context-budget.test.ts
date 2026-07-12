import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  estimateTokens,
  totalTokens,
  fitOpenAiMessages,
  isContextOverflow
} from './context-budget'

const MODULE_PATH = join(__dirname, 'context-budget.ts')

/**
 * Runs `fitOpenAiMessages(...)` in a disposable child process with a hard
 * wall-clock timeout, so we can PROVE the function terminates (never spins)
 * without any risk of hanging the test runner itself. Returns whether the call
 * completed within `timeoutMs` and, if so, its result.
 *
 * This guards the `keepRecentExchanges: 0` termination path (a former
 * infinite-loop bug — see the regression tests below). We deliberately do NOT
 * import context-budget.ts's private helpers here; the probe script re-derives
 * the same fixture shape inline so it has zero dependency on anything outside
 * the public API under test.
 */
function runFitInChildProcess(
  args: { numExchanges: number; resultSize: number; budget: number; keepRecentExchanges: number },
  timeoutMs: number
): { completed: boolean; evicted?: number; messageCount?: number; signal?: string | null } {
  const script = join(tmpdir(), `context-budget-hang-probe-${process.pid}-${Date.now()}.mjs`)
  const src = `
import { fitOpenAiMessages } from ${JSON.stringify(MODULE_PATH)};
function bigToolResult(seed, size) {
  const chunk = 'result-chunk-' + seed + '-';
  return chunk.repeat(Math.ceil(size / chunk.length)).slice(0, size);
}
const SYSTEM_MSG = { role: 'system', content: 'sys' };
const USER_PROMPT = { role: 'user', content: 'user prompt' };
function makeExchange(index, resultSize) {
  const toolCalls = [{ id: 'call_' + index + '_0', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ cmd: 'grep TODO_' + index }) } }];
  const assistantMsg = { role: 'assistant', content: null, tool_calls: toolCalls };
  const toolMsgs = toolCalls.map((tc) => ({ role: 'tool', tool_call_id: tc.id, content: bigToolResult(index, resultSize) }));
  return [assistantMsg, ...toolMsgs];
}
function buildTranscript(n, resultSize) {
  const messages = [SYSTEM_MSG, USER_PROMPT];
  for (let i = 0; i < n; i++) messages.push(...makeExchange(i, resultSize));
  return messages;
}
const messages = buildTranscript(${args.numExchanges}, ${args.resultSize});
const result = fitOpenAiMessages(messages, { budget: ${args.budget}, keepRecentExchanges: ${args.keepRecentExchanges} });
process.stdout.write(JSON.stringify({ evicted: result.evicted, messageCount: result.messages.length }));
`
  writeFileSync(script, src)
  const r = spawnSync(process.execPath, ['--import', 'tsx', script], {
    timeout: timeoutMs,
    encoding: 'utf8',
    cwd: join(__dirname, '..', '..', '..')
  })
  if (r.error && (r.error as any).code === 'ETIMEDOUT') {
    return { completed: false, signal: r.signal }
  }
  if (r.status !== 0) {
    throw new Error(`probe child process failed unexpectedly: status=${r.status} stderr=${r.stderr}`)
  }
  const parsed = JSON.parse(r.stdout)
  return { completed: true, evicted: parsed.evicted, messageCount: parsed.messageCount }
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/** A large-ish tool result body so budgets are exceeded realistically. */
function bigToolResult(seed: number, size = 4000): string {
  const chunk = `result-chunk-${seed}-`
  return chunk.repeat(Math.ceil(size / chunk.length)).slice(0, size)
}

const SYSTEM_MSG = {
  role: 'system' as const,
  content: 'You are the Kennel agent. Use tools to inspect the repository and answer the user.'
}

const USER_PROMPT = {
  role: 'user' as const,
  content: 'Please investigate why the build is failing and summarize the root cause.'
}

/** One assistant tool-call message + N tool-result messages answering it. */
function makeExchange(index: number, opts?: { resultSize?: number; toolCount?: number }) {
  const toolCount = opts?.toolCount ?? 1
  const toolCalls = Array.from({ length: toolCount }, (_, j) => ({
    id: `call_${index}_${j}`,
    type: 'function' as const,
    function: {
      name: 'run_shell',
      arguments: JSON.stringify({ cmd: `grep -R "TODO_${index}_${j}" .` })
    }
  }))
  const assistantMsg = {
    role: 'assistant' as const,
    content: null,
    tool_calls: toolCalls
  }
  const toolMsgs = toolCalls.map((tc) => ({
    role: 'tool' as const,
    tool_call_id: tc.id,
    content: bigToolResult(index, opts?.resultSize ?? 4000)
  }))
  return [assistantMsg, ...toolMsgs]
}

/** Build a full transcript: system + user + N exchanges. */
function buildTranscript(numExchanges: number, opts?: { resultSize?: number; toolCount?: number }) {
  const messages: any[] = [SYSTEM_MSG, USER_PROMPT]
  for (let i = 0; i < numExchanges; i++) {
    messages.push(...makeExchange(i, opts))
  }
  return messages
}

/** Assert that every assistant-with-tool_calls message in `messages` is
 * immediately followed by exactly the tool messages that answer its tool_calls
 * (by tool_call_id), with no orphaned tool messages anywhere. */
function assertNoSplitExchanges(messages: any[]) {
  let i = 0
  while (i < messages.length) {
    const m = messages[i]
    if (m.role === 'tool') {
      assert.fail(`orphan tool message at index ${i} (tool_call_id=${m.tool_call_id})`)
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const expectedIds = m.tool_calls.map((tc: any) => tc.id)
      const gotIds: string[] = []
      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        gotIds.push(messages[j].tool_call_id)
        j++
      }
      assert.deepEqual(gotIds, expectedIds, `exchange at index ${i} is split or malformed`)
      i = j
      continue
    }
    i++
  }
}

function countExchanges(messages: any[]): number {
  return messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length).length
}

function isEvictionMarker(m: any): boolean {
  return m.role === 'user' && typeof m.content === 'string' && m.content.includes('context-management note')
}

// ---------------------------------------------------------------------------
// estimateTokens
// ---------------------------------------------------------------------------

describe('estimateTokens', () => {
  test('empty string is 0 tokens', () => {
    assert.equal(estimateTokens(''), 0)
  })

  test('rounds up (ceil) chars/4', () => {
    assert.equal(estimateTokens('a'), 1) // 1/4 -> ceil -> 1
    assert.equal(estimateTokens('ab'), 1) // 2/4 -> ceil -> 1
    assert.equal(estimateTokens('abc'), 1) // 3/4 -> ceil -> 1
    assert.equal(estimateTokens('abcd'), 1) // 4/4 -> exactly 1
    assert.equal(estimateTokens('abcde'), 2) // 5/4 -> ceil -> 2
  })

  test('scales linearly with length for exact multiples of 4', () => {
    assert.equal(estimateTokens('x'.repeat(400)), 100)
    assert.equal(estimateTokens('x'.repeat(4000)), 1000)
  })

  test('off-by-one over a multiple of 4 still rounds up to the next token', () => {
    assert.equal(estimateTokens('x'.repeat(401)), 101)
  })
})

// ---------------------------------------------------------------------------
// totalTokens
// ---------------------------------------------------------------------------

describe('totalTokens', () => {
  test('sums plain string-content messages plus per-message overhead', () => {
    const messages = [SYSTEM_MSG, USER_PROMPT]
    const expected =
      4 + estimateTokens(SYSTEM_MSG.content) + (4 + estimateTokens(USER_PROMPT.content))
    assert.equal(totalTokens(messages as any), expected)
  })

  test('counts tool_calls function name + arguments toward the assistant message', () => {
    const bare = {
      role: 'assistant' as const,
      content: null
    }
    const withCalls = {
      role: 'assistant' as const,
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function' as const,
          function: { name: 'run_shell', arguments: JSON.stringify({ cmd: 'ls -la' }) }
        }
      ]
    }
    const bareTokens = totalTokens([bare] as any)
    const withCallsTokens = totalTokens([withCalls] as any)
    const expectedExtra = estimateTokens('run_shell') + estimateTokens(JSON.stringify({ cmd: 'ls -la' }))
    assert.equal(withCallsTokens - bareTokens, expectedExtra)
  })

  test('sums across a whole multi-exchange transcript consistently with per-message math', () => {
    const messages = buildTranscript(3, { resultSize: 500 })
    let manual = 0
    for (const m of messages) {
      manual += 4
      if (typeof m.content === 'string') manual += estimateTokens(m.content)
      if (Array.isArray(m.tool_calls)) {
        for (const c of m.tool_calls) {
          manual += estimateTokens(c.function.name) + estimateTokens(c.function.arguments)
        }
      }
    }
    assert.equal(totalTokens(messages as any), manual)
  })

  test('empty message list is 0', () => {
    assert.equal(totalTokens([]), 0)
  })
})

// ---------------------------------------------------------------------------
// fitOpenAiMessages
// ---------------------------------------------------------------------------

describe('fitOpenAiMessages', () => {
  test('no-op when transcript already fits: evicted === 0 and messages untouched', () => {
    const messages = buildTranscript(2, { resultSize: 200 })
    const budget = totalTokens(messages as any) + 1000 // plenty of headroom
    const result = fitOpenAiMessages(messages as any, { budget })
    assert.equal(result.evicted, 0)
    assert.deepEqual(result.messages, messages)
  })

  test('evicts the oldest exchange(s) first when over budget', () => {
    // 6 exchanges, each with a distinctive tool result body so we can identify
    // which ones survive.
    const messages = buildTranscript(6, { resultSize: 3000 })
    const full = totalTokens(messages as any)
    // Budget that should force dropping roughly the oldest 2-3 exchanges but
    // still comfortably fit head + keepRecent(3) + marker.
    const budget = Math.floor(full * 0.55)
    const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 3 })

    assert.ok(result.evicted > 0, 'expected some eviction to occur')

    // Identify which exchange indices (0..5) remain by looking at tool_call ids
    // embedded as call_<index>_<j>.
    const remainingIndices = new Set<number>()
    for (const m of result.messages) {
      if ((m as any).role === 'assistant' && Array.isArray((m as any).tool_calls)) {
        for (const tc of (m as any).tool_calls) {
          const match = /^call_(\d+)_/.exec(tc.id)
          if (match) remainingIndices.add(Number(match[1]))
        }
      }
    }
    const droppedIndices = [0, 1, 2, 3, 4, 5].filter((i) => !remainingIndices.has(i))
    assert.ok(droppedIndices.length > 0, 'expected at least one exchange dropped')
    // Every dropped index must be older (smaller) than every remaining index —
    // i.e. we evicted a contiguous oldest prefix, never a newer exchange while
    // an older one survives.
    const maxDropped = Math.max(...droppedIndices)
    const minRemaining = Math.min(...remainingIndices)
    assert.ok(
      maxDropped < minRemaining,
      `expected oldest-first eviction; dropped=${droppedIndices} remaining=${[...remainingIndices]}`
    )
  })

  test('never evicts the system message or original user prompt; they stay first, in order', () => {
    const messages = buildTranscript(8, { resultSize: 3000 })
    const budget = 300 // very tight, forces heavy eviction
    const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 1 })

    assert.equal((result.messages[0] as any).role, 'system')
    assert.equal((result.messages[0] as any).content, SYSTEM_MSG.content)
    assert.equal((result.messages[1] as any).role, 'user')
    assert.equal((result.messages[1] as any).content, USER_PROMPT.content)
  })

  test('retains at least keepRecentExchanges most-recent exchanges (default = 3)', () => {
    const messages = buildTranscript(10, { resultSize: 2000 })
    const budget = 50 // pathologically tight to force max eviction under the default floor
    const result = fitOpenAiMessages(messages as any, { budget }) // default keepRecentExchanges

    const remaining = countExchanges(result.messages)
    assert.ok(remaining >= 3, `expected >=3 retained exchanges by default, got ${remaining}`)

    // The retained exchanges must be the 3 most recent (indices 7, 8, 9).
    const remainingIndices = new Set<number>()
    for (const m of result.messages) {
      if ((m as any).role === 'assistant' && Array.isArray((m as any).tool_calls)) {
        for (const tc of (m as any).tool_calls) {
          const match = /^call_(\d+)_/.exec(tc.id)
          if (match) remainingIndices.add(Number(match[1]))
        }
      }
    }
    assert.deepEqual([...remainingIndices].sort((a, b) => a - b), [7, 8, 9])
  })

  test('retains at least keepRecentExchanges most-recent exchanges (explicit value = 2)', () => {
    const messages = buildTranscript(10, { resultSize: 2000 })
    const budget = 50
    const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 2 })

    const remaining = countExchanges(result.messages)
    assert.ok(remaining >= 2, `expected >=2 retained exchanges, got ${remaining}`)

    const remainingIndices = new Set<number>()
    for (const m of result.messages) {
      if ((m as any).role === 'assistant' && Array.isArray((m as any).tool_calls)) {
        for (const tc of (m as any).tool_calls) {
          const match = /^call_(\d+)_/.exec(tc.id)
          if (match) remainingIndices.add(Number(match[1]))
        }
      }
    }
    assert.deepEqual([...remainingIndices].sort((a, b) => a - b), [8, 9])
  })

  test('inserts exactly ONE eviction marker regardless of how many exchanges were dropped, right after the protected head', () => {
    const messages = buildTranscript(9, { resultSize: 3000 })
    const budget = 400
    const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 2 })

    assert.ok(result.evicted >= 2, `expected multiple exchanges evicted, got ${result.evicted}`)

    const markers = result.messages.filter(isEvictionMarker)
    assert.equal(markers.length, 1, 'expected exactly one eviction marker message')

    // It must sit immediately after the protected head (system + user prompt),
    // i.e. at index 2.
    assert.equal(result.messages[2], markers[0])
    assert.ok((markers[0] as any).content.includes(String(result.evicted)))
  })

  test('no marker is inserted when nothing was evicted', () => {
    const messages = buildTranscript(2, { resultSize: 100 })
    const budget = totalTokens(messages as any) + 500
    const result = fitOpenAiMessages(messages as any, { budget })
    assert.equal(result.evicted, 0)
    assert.equal(result.messages.filter(isEvictionMarker).length, 0)
  })

  test('never splits an exchange: every assistant-with-tool_calls keeps its tool results, no orphan tool messages', () => {
    const messages = buildTranscript(12, { resultSize: 2500, toolCount: 2 })
    const budget = 600
    const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 3 })
    assertNoSplitExchanges(result.messages)
  })

  test('never splits an exchange across a range of budgets and exchange counts', () => {
    for (const numExchanges of [1, 2, 5, 7, 15]) {
      for (const budget of [50, 200, 1000, 5000, 100000]) {
        const messages = buildTranscript(numExchanges, { resultSize: 1500 })
        const result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 3 })
        assertNoSplitExchanges(result.messages)
      }
    }
  })

  test('floor case: budget too small even for head + keepRecent — returns best-effort without throwing or hanging', () => {
    const messages = buildTranscript(6, { resultSize: 3000 })
    const budget = 1 // impossibly small
    let result: ReturnType<typeof fitOpenAiMessages> | undefined
    assert.doesNotThrow(() => {
      result = fitOpenAiMessages(messages as any, { budget, keepRecentExchanges: 3 })
    })
    assert.ok(result)
    // Still respects the keepRecentExchanges floor: didn't evict down past it.
    const remaining = countExchanges(result!.messages)
    assert.equal(remaining, 3)
    assert.equal(result!.evicted, 3) // 6 total - 3 kept = 3 dropped before hitting the floor
    // Best-effort result still exceeds budget (there's nothing more it can do).
    assert.ok(totalTokens(result!.messages) > budget)
    // Head is still intact even though the overall result overflows the budget.
    assert.equal((result!.messages[0] as any).role, 'system')
    assert.equal((result!.messages[1] as any).role, 'user')
  })

  // ---------------------------------------------------------------------
  // REGRESSION: fitOpenAiMessages must TERMINATE when keepRecentExchanges is 0
  // (or negative, which clamps to 0) even if the budget is too tight to fit
  // even the last remaining exchange.
  //
  // History: this used to hang forever. Once the tail was reduced to a single
  // exchange with keepRecent 0, the loop computed `dropEnd = starts[1]` — but
  // `starts` had only one element, so `starts[1]` was `undefined` and
  // `tail.slice(undefined)` copied the tail unchanged, spinning `while (true)`.
  // Fixed by dropping through `tail.length` when there is no next boundary, so
  // the last exchange is actually evicted and the loop converges to a
  // best-effort head + marker.
  //
  // We run the call in a disposable child process with a hard wall-clock
  // timeout so a regression to the hang is caught as a timeout, never as a
  // frozen test runner.
  test('keepRecentExchanges=0 + too-tight budget terminates (best-effort), does not hang', () => {
    const probe = runFitInChildProcess(
      { numExchanges: 1, resultSize: 3000, budget: 1, keepRecentExchanges: 0 },
      5000
    )
    assert.equal(probe.completed, true, 'expected the call to return promptly, not hang')
    assert.equal(probe.evicted, 1, 'the single exchange should be evicted')
    // Best effort = system + original user prompt + one eviction marker.
    assert.equal(probe.messageCount, 3)
  })

  test('keepRecentExchanges=0 with multiple exchanges evicts all of them and terminates', () => {
    const probe = runFitInChildProcess(
      { numExchanges: 4, resultSize: 3000, budget: 1, keepRecentExchanges: 0 },
      5000
    )
    assert.equal(probe.completed, true, 'expected the call to return promptly, not hang')
    assert.equal(probe.evicted, 4, 'all four exchanges should be evicted')
    assert.equal(probe.messageCount, 3)
  })

  test('negative keepRecentExchanges clamps to 0 and also terminates', () => {
    const probe = runFitInChildProcess(
      { numExchanges: 4, resultSize: 3000, budget: 1, keepRecentExchanges: -5 },
      5000
    )
    assert.equal(probe.completed, true, 'expected the call to return promptly, not hang')
    assert.equal(probe.evicted, 4)
    assert.equal(probe.messageCount, 3)
  })

  test('sanity: keepRecentExchanges=1 with the same too-tight budget does NOT hang (bug requires keepRecent=0)', () => {
    // Control case proving the hang is specific to keepRecent hitting 0 exactly
    // at the single-exchange floor, not tight budgets in general.
    const messages = buildTranscript(4, { resultSize: 3000 })
    const result = fitOpenAiMessages(messages as any, { budget: 1, keepRecentExchanges: 1 })
    assert.equal(countExchanges(result.messages), 1)
    assert.equal(result.evicted, 3)
  })

  test('does not evict when already exactly at budget boundary', () => {
    const messages = buildTranscript(1, { resultSize: 100 })
    const exact = totalTokens(messages as any)
    const result = fitOpenAiMessages(messages as any, { budget: exact })
    assert.equal(result.evicted, 0)
    assert.deepEqual(result.messages, messages)
  })

  test('single exchange, tight budget, default keepRecent floor prevents any eviction', () => {
    const messages = buildTranscript(1, { resultSize: 5000 })
    const budget = 10 // way under, but only 1 exchange exists <= default keepRecent(3)
    const result = fitOpenAiMessages(messages as any, { budget })
    assert.equal(result.evicted, 0)
    assert.equal(countExchanges(result.messages), 1)
    assertNoSplitExchanges(result.messages)
  })
})

// ---------------------------------------------------------------------------
// isContextOverflow
// ---------------------------------------------------------------------------

describe('isContextOverflow', () => {
  test('true: OpenAI-style 400 "exceeds the maximum context length"', () => {
    assert.equal(
      isContextOverflow({
        status: 400,
        message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."
      }),
      true
    )
  })

  test('true: llama.cpp-style message with n_ctx, no status field', () => {
    assert.equal(
      isContextOverflow({
        message: 'the request exceeds the available context size, try increasing n_ctx'
      }),
      true
    )
  })

  test('true: nested error.message shape (OpenAI SDK error envelope)', () => {
    assert.equal(
      isContextOverflow({
        status: 400,
        error: { message: 'Prompt is too long: 10000 tokens > 8000 maximum' }
      }),
      true
    )
  })

  test('true: 413 payload-too-large phrased as context window', () => {
    assert.equal(
      isContextOverflow({ status: 413, message: 'context window exceeded' }),
      true
    )
  })

  test('true: 422 unprocessable phrased as reduce the length', () => {
    assert.equal(
      isContextOverflow({ status: 422, message: 'Please reduce the length of the messages.' }),
      true
    )
  })

  test('false: generic 500 internal error', () => {
    assert.equal(isContextOverflow({ status: 500, message: 'internal error' }), false)
  })

  test('false: 401 auth error even if it mentioned context-like words would still be false due to status', () => {
    assert.equal(
      isContextOverflow({ status: 401, message: 'invalid api key' }),
      false
    )
  })

  test('false: 400 error unrelated to context (e.g. bad request body)', () => {
    assert.equal(
      isContextOverflow({ status: 400, message: 'Invalid value for temperature: must be between 0 and 2' }),
      false
    )
  })

  test('false: undefined/empty error', () => {
    assert.equal(isContextOverflow(undefined), false)
    assert.equal(isContextOverflow({}), false)
  })

  test('false: overflow-looking message but disqualifying status (404)', () => {
    assert.equal(
      isContextOverflow({ status: 404, message: 'maximum context length exceeded' }),
      false
    )
  })
})
