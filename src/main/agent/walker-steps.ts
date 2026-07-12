import type { AgentStep } from '@shared/types'
import type { AgentStreamEvent } from './provider-types'

/**
 * Accumulates the tool calls an orchestrator (Walker / Care Taker) makes within a
 * turn, so the decision process — not just the final answer — is persisted with
 * the assistant message and survives a restart. Pure and unit-testable; no I/O.
 */
export interface StepAccumulator {
  steps: AgentStep[]
  /** call-id → step, so a tool_result can mark the exact call it answered. */
  byCall: Map<string, AgentStep>
}

export function newStepAccumulator(): StepAccumulator {
  return { steps: [], byCall: new Map() }
}

/**
 * Fold one stream event into the accumulator: a `tool_call` appends a step; the
 * matching `tool_result` records whether it succeeded. Other events are ignored.
 */
export function recordStep(acc: StepAccumulator, ev: AgentStreamEvent): void {
  if (ev.type === 'tool_call') {
    const step: AgentStep = { tool: ev.tool, input: compactStepInput(ev.input) }
    acc.steps.push(step)
    acc.byCall.set(ev.callId, step)
  } else if (ev.type === 'tool_result') {
    const step = acc.byCall.get(ev.callId)
    if (step) step.ok = ev.ok
  }
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** A compact one-line rendering of a tool input for the persisted step. */
export function compactStepInput(input: unknown): string | undefined {
  if (input == null) return undefined
  if (typeof input === 'string') return clip(input, 160) || undefined
  if (typeof input !== 'object') return clip(String(input), 160)
  const obj = input as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 0) return undefined
  const parts = keys.slice(0, 4).map((k) => `${k}=${clip(String(obj[k]), 60)}`)
  return clip(parts.join(' '), 160)
}
