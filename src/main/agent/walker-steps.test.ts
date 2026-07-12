import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { newStepAccumulator, recordStep, compactStepInput } from './walker-steps'
import type { AgentStreamEvent } from './provider-types'

describe('walker step accumulator (decision-process persistence)', () => {
  test('records a tool call as a step with a compact input', () => {
    const acc = newStepAccumulator()
    recordStep(acc, {
      type: 'tool_call',
      callId: 'c1',
      tool: 'spawn_agentic_node',
      input: { persona: 'Coder', prompt: 'add a retry', focus_paths: ['src/auth.ts'] }
    })
    assert.equal(acc.steps.length, 1)
    assert.equal(acc.steps[0].tool, 'spawn_agentic_node')
    assert.match(acc.steps[0].input!, /persona=Coder/)
    assert.equal(acc.steps[0].ok, undefined) // no result yet
  })

  test('a tool result marks the matching call ok/failed by callId', () => {
    const acc = newStepAccumulator()
    recordStep(acc, { type: 'tool_call', callId: 'a', tool: 'find_in_repo', input: { query: 'x' } })
    recordStep(acc, { type: 'tool_call', callId: 'b', tool: 'read_node', input: { node: 'n1' } })
    recordStep(acc, { type: 'tool_result', callId: 'b', ok: false, preview: 'boom' })
    recordStep(acc, { type: 'tool_result', callId: 'a', ok: true, preview: 'hit' })
    // Matched by callId, not by order.
    assert.equal(acc.steps[0].tool, 'find_in_repo')
    assert.equal(acc.steps[0].ok, true)
    assert.equal(acc.steps[1].tool, 'read_node')
    assert.equal(acc.steps[1].ok, false)
  })

  test('non-tool events (thinking / assistant / status) are ignored', () => {
    const acc = newStepAccumulator()
    const events: AgentStreamEvent[] = [
      { type: 'thinking', text: 'hmm' },
      { type: 'assistant', text: 'ok' },
      { type: 'status', text: 'working' }
    ]
    for (const ev of events) recordStep(acc, ev)
    assert.equal(acc.steps.length, 0)
  })

  test('a full turn produces an ordered, resolved step list', () => {
    const acc = newStepAccumulator()
    const turn: AgentStreamEvent[] = [
      { type: 'thinking', text: 'plan' },
      { type: 'tool_call', callId: '1', tool: 'get_canvas', input: {} },
      { type: 'tool_result', callId: '1', ok: true, preview: '…' },
      { type: 'tool_call', callId: '2', tool: 'spawn_agentic_node', input: { prompt: 'do it' } },
      { type: 'tool_result', callId: '2', ok: true, preview: 'spawned' },
      { type: 'assistant', text: 'done' }
    ]
    for (const ev of turn) recordStep(acc, ev)
    assert.deepEqual(
      acc.steps.map((s) => [s.tool, s.ok]),
      [
        ['get_canvas', true],
        ['spawn_agentic_node', true]
      ]
    )
  })
})

describe('compactStepInput', () => {
  test('summarizes an object by its first keys', () => {
    const s = compactStepInput({ persona: 'Coder', prompt: 'fix bug', node: 'n1' })
    assert.match(s!, /persona=Coder/)
    assert.match(s!, /prompt=fix bug/)
  })
  test('returns undefined for null and empty objects', () => {
    assert.equal(compactStepInput(null), undefined)
    assert.equal(compactStepInput(undefined), undefined)
    assert.equal(compactStepInput({}), undefined)
  })
  test('passes through and clips a long string input', () => {
    const long = 'x'.repeat(500)
    const s = compactStepInput(long)!
    assert.ok(s.length <= 161)
    assert.ok(s.endsWith('…'))
  })
})
