import OpenAI from 'openai'
import {
  MAX_ITERATIONS,
  type AgentRunOptions,
  type AgentRunResult,
  type RunUsage
} from './provider-types'
import { fitOpenAiMessages, isContextOverflow } from './context-budget'

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam

/** Fraction of the context budget reserved for the model's reply each turn. */
const RESERVE_FRACTION = 0.25
const RESERVE_MIN = 512
const RESERVE_MAX = 4096

/**
 * Real agentic loop for OpenAI and any OpenAI-compatible endpoint (local or
 * hosted) via a configurable baseURL. Uses Chat Completions function calling.
 *
 * When `contextBudget` is set (local models), the transcript is fitted under the
 * budget before every call, and a server-side context overflow is met by
 * compacting harder and retrying — not by killing the run. If it still cannot
 * fit, the overflow error is surfaced (a real failure, never a silent dead node).
 */
export async function runOpenAIAgent(opts: AgentRunOptions): Promise<AgentRunResult> {
  const client = new OpenAI({
    apiKey: opts.apiKey || 'not-needed',
    baseURL: opts.baseUrl || undefined,
    dangerouslyAllowBrowser: false
  })

  const tools = opts.tools.map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description, parameters: t.schema }
  }))

  let messages: Msg[] = [
    { role: 'system', content: opts.systemPrompt },
    ...(opts.history ?? []).map((h) => ({ role: h.role, content: h.content }) as Msg),
    { role: 'user' as const, content: opts.userPrompt }
  ]
  let finalText = ''
  let completed = false
  const usage: RunUsage = { inputTokens: 0, outputTokens: 0 }

  const budget = opts.contextBudget
  const reserve = budget
    ? Math.min(RESERVE_MAX, Math.max(RESERVE_MIN, Math.floor(budget * RESERVE_FRACTION)))
    : 0

  const maxIterations = opts.maxIterations ?? MAX_ITERATIONS
  for (let i = 0; i < maxIterations; i++) {
    if (opts.signal.aborted) throw new Error('Run cancelled.')

    // Proactively fit the transcript under the served window (local models only).
    if (budget) {
      messages = fitOpenAiMessages(messages, { budget: budget - reserve }).messages
    }

    const completion = await createWithOverflowRecovery(client, opts, tools, () => messages, (m) => {
      messages = m
    })

    if (completion.usage) {
      usage.inputTokens += completion.usage.prompt_tokens ?? 0
      usage.outputTokens += completion.usage.completion_tokens ?? 0
    }

    const choice = completion.choices[0]
    const msg = choice?.message
    if (!msg) break

    if (msg.content) {
      finalText = msg.content
      opts.emit({ type: 'assistant', text: msg.content })
    }

    const toolCalls = msg.tool_calls ?? []
    if (toolCalls.length === 0) {
      completed = true
      break
    }

    // Push the assistant message (with its tool calls) before the results.
    messages.push({
      role: 'assistant',
      content: msg.content ?? '',
      tool_calls: toolCalls
    })

    for (const call of toolCalls) {
      if (call.type !== 'function') continue
      let input: unknown = {}
      try {
        input = call.function.arguments ? JSON.parse(call.function.arguments) : {}
      } catch {
        // Genuine input uncertainty: a weak model can emit invalid JSON args.
        input = {}
      }
      opts.emit({ type: 'tool_call', callId: call.id, tool: call.function.name, input })
      const result = await opts.execute(call.function.name, input)
      opts.emit({
        type: 'tool_result',
        callId: call.id,
        ok: result.ok,
        preview: result.content.slice(0, 600)
      })
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.content })
    }
  }

  if (!completed) {
    finalText =
      (finalText ? finalText + '\n\n' : '') +
      '[Reached the step limit before finishing — stopped here.]'
  }
  return { finalText, usage }
}

/**
 * Issue a completion; if the server rejects it for context overflow, compact the
 * transcript harder and retry. Only a genuine overflow is retried — every other
 * error propagates immediately. If compaction can no longer shrink the transcript,
 * the overflow is rethrown so the run fails loudly instead of hanging.
 */
async function createWithOverflowRecovery(
  client: OpenAI,
  opts: AgentRunOptions,
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
  getMessages: () => Msg[],
  setMessages: (m: Msg[]) => void
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
  const MAX_OVERFLOW_RETRIES = 4
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.chat.completions.create(
        { model: opts.model, messages: getMessages(), tools, tool_choice: 'auto' },
        { signal: opts.signal }
      )
    } catch (err) {
      if (!isContextOverflow(err) || attempt >= MAX_OVERFLOW_RETRIES) throw err
      // Shrink aggressively: target ~60% of the current estimated size, keeping
      // fewer recent exchanges each retry.
      const before = getMessages()
      const fitted = fitOpenAiMessages(before, {
        budget: Math.floor(estimatedSize(before) * 0.6),
        keepRecentExchanges: Math.max(1, 3 - attempt)
      })
      if (fitted.evicted === 0) throw err // nothing left to drop — fail loudly
      setMessages(fitted.messages)
    }
  }
}

function estimatedSize(messages: Msg[]): number {
  let n = 0
  for (const m of messages) {
    if (typeof m.content === 'string') n += m.content.length
  }
  return Math.ceil(n / 4)
}
