import type OpenAI from 'openai'

/**
 * Context-window management for the agent loops. A small local model is served
 * with a fixed context (e.g. 8192 tokens); an unmanaged transcript overflows it
 * within a few tool rounds and the server hard-rejects the request. This module
 * keeps the transcript inside a token budget by evicting the OLDEST tool
 * exchanges (never the system prompt, the task, or the most recent turns).
 *
 * The token count is a deliberate ESTIMATE — we don't have the served model's
 * tokenizer, so chars/4 is the honest best we can do. That is genuine
 * uncertainty in processing, so an estimate is correct here (not a papered-over
 * failure). Everything else is exact: which messages are protected, which form
 * an evictable exchange, and when we can no longer fit (at which point the caller
 * must surface a real error, never a silent dead node).
 */

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam

/** ~4 chars per token is the standard rough estimate for English + code. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

const PER_MESSAGE_OVERHEAD = 4 // role/formatting tokens the API adds per message

function messageTokens(m: Msg): number {
  let t = PER_MESSAGE_OVERHEAD
  if (typeof m.content === 'string') t += estimateTokens(m.content)
  else if (Array.isArray(m.content)) {
    for (const part of m.content as any[]) {
      if (typeof part?.text === 'string') t += estimateTokens(part.text)
    }
  }
  if (m.role === 'assistant' && Array.isArray((m as any).tool_calls)) {
    for (const c of (m as any).tool_calls) {
      t += estimateTokens(c.function?.name ?? '') + estimateTokens(c.function?.arguments ?? '')
    }
  }
  return t
}

export function totalTokens(messages: Msg[]): number {
  return messages.reduce((sum, m) => sum + messageTokens(m), 0)
}

/**
 * The protected head is the leading run of messages that frame the task and must
 * never be evicted: the system prompt, any prior conversation `history`, and the
 * original user prompt — i.e. everything BEFORE the first assistant-with-tool_calls
 * or tool-result message the run appended.
 */
function headEnd(messages: Msg[]): number {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'tool') return i
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls) && (m as any).tool_calls.length)
      return i
  }
  return messages.length
}

/**
 * Group the dynamic tail into exchanges. One exchange = an assistant message that
 * requested tool calls, plus the tool-result messages that answered it. They must
 * be evicted together — an assistant tool_calls message without its results (or
 * vice-versa) is an API error.
 */
function exchangeBoundaries(messages: Msg[], from: number): number[] {
  const starts: number[] = []
  for (let i = from; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant' && Array.isArray((m as any).tool_calls) && (m as any).tool_calls.length)
      starts.push(i)
  }
  return starts
}

export interface FitOptions {
  /** Target token ceiling the returned transcript must fit under. */
  budget: number
  /** Always retain at least this many of the most recent exchanges. */
  keepRecentExchanges?: number
}

export interface FitResult {
  messages: Msg[]
  /** How many exchanges were dropped (0 = transcript already fit). */
  evicted: number
}

/**
 * Return a copy of `messages` that fits under `budget`, dropping the oldest
 * evictable exchanges and inserting ONE marker where they were so the model knows
 * information was elided (and can re-fetch it). If even the protected head plus
 * the retained recent exchanges exceed the budget, we stop evicting and return
 * what remains — the caller is then responsible for surfacing the overflow rather
 * than pretending it fit.
 */
export function fitOpenAiMessages(messages: Msg[], opts: FitOptions): FitResult {
  const keepRecent = Math.max(0, opts.keepRecentExchanges ?? 3)
  if (totalTokens(messages) <= opts.budget) return { messages, evicted: 0 }

  const hEnd = headEnd(messages)
  const head = messages.slice(0, hEnd)
  let tail = messages.slice(hEnd)

  let evicted = 0
  // Repeatedly drop the OLDEST exchange from the tail until we fit or we've hit
  // the recent-exchange floor.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const combined = evicted > 0 ? [...head, evictionMarker(evicted), ...tail] : [...head, ...tail]
    if (totalTokens(combined) <= opts.budget) return { messages: combined, evicted }

    const starts = exchangeBoundaries(tail, 0)
    if (starts.length === 0 || starts.length <= keepRecent) {
      // Can't evict further without dropping recent context — return best effort;
      // the caller decides whether this still overflows and must error out.
      const finalMsgs = evicted > 0 ? [...head, evictionMarker(evicted), ...tail] : [...head, ...tail]
      return { messages: finalMsgs, evicted }
    }
    // Drop the OLDEST exchange: from its start up to the next start. When it's the
    // last remaining exchange (keepRecent 0), there is no next start, so drop
    // through the end of the tail — never `slice(undefined)`, which would copy the
    // tail unchanged and spin the loop forever.
    const dropEnd = starts.length >= 2 ? starts[1] : tail.length
    tail = tail.slice(dropEnd)
    evicted += 1
  }
}

function evictionMarker(count: number): Msg {
  return {
    role: 'user',
    content:
      `[context-management note: ${count} earlier tool call${count === 1 ? '' : 's'} and ` +
      `${count === 1 ? 'its result was' : 'their results were'} elided to stay within the ` +
      `context window. Re-run a tool if you need that information again.]`
  }
}

/**
 * Whether an error thrown by an OpenAI-compatible server is a context-length
 * overflow (llama.cpp, vLLM, and OpenAI all phrase it differently). This is the
 * one genuinely uncertain signal — a server rejecting an over-length prompt — so
 * the caller reacts by compacting and retrying rather than killing the run.
 */
export function isContextOverflow(err: unknown): boolean {
  const anyErr = err as any
  const status = anyErr?.status ?? anyErr?.response?.status
  const msg = String(anyErr?.message ?? anyErr?.error?.message ?? '').toLowerCase()
  const looksLikeOverflow =
    /context (length|window|size)|n_ctx|maximum context|too many tokens|exceed|prompt is too long|reduce the length/.test(
      msg
    )
  return looksLikeOverflow && (status === undefined || status === 400 || status === 413 || status === 422)
}
