// ── Model + provider reference validation ───────────────────────────────────
// A persona, the Walker, and the Care Taker each reference a provider by id and a
// model by name. Providers come and go (deleted, re-tested with a shrunken model
// list, a local model removed) and these references can silently rot. This module
// finds the rotted references so the app can flag them and offer a project-wide
// re-assignment to a provider + model that still exists.
//
// Pure + dependency-free so both the main process and the renderer can run it.

import type { AgentPersona, CaretakerConfig, ProviderConfig, WalkerConfig } from './types'

/**
 * Provider id of the built-in local (llama.cpp) provider. Mirrors
 * `LOCAL_PROVIDER_ID` in src/main/services/local-llm.ts. The local provider only
 * advertises the *currently served* alias as its single model, so "model not in
 * the provider's list" is meaningless for it — we never flag a model mismatch on
 * the local provider (a missing local provider is still flagged like any other).
 */
export const LOCAL_PROVIDER_ID = 'kennel-local-llm'

export type RefHolderKind = 'persona' | 'walker' | 'caretaker'

/** One thing that holds a (providerId, model) reference. */
export interface RefHolder {
  kind: RefHolderKind
  /** A persona's id, or the literal 'walker' / 'caretaker' for the singletons. */
  id: string
  /** Display name (persona name, or "Walker" / "Care Taker"). */
  name: string
  /** Persona avatar emoji (personas only). */
  emoji?: string
  /** Persona accent color (personas only). */
  color?: string
}

export type BrokenReason = 'missing-provider' | 'missing-model'

/** A distinct broken (providerId, model) selection and everyone pointing at it. */
export interface BrokenSelection {
  providerId: string
  model: string
  /** The provider's display name when it still exists (missing-model), else null. */
  providerName: string | null
  reason: BrokenReason
  holders: RefHolder[]
}

export interface ModelRef {
  providerId: string
  model: string
}

export interface ValidationInput {
  providers: ProviderConfig[]
  /** Personas in scope — the active project's membership (already filtered). */
  personas: AgentPersona[]
  walker: WalkerConfig | null
  caretaker: CaretakerConfig | null
}

/** Whether a provider can legitimately offer `model`. Lenient by design so we
 *  never false-positive: an untested provider (empty model list) and the local
 *  provider both pass any model. */
function providerOffersModel(provider: ProviderConfig, model: string): boolean {
  if (provider.id === LOCAL_PROVIDER_ID) return true
  const models = provider.models
  if (!models || models.length === 0) return true
  return models.includes(model) || provider.defaultModel === model
}

/**
 * Find every (providerId, model) reference — held by an in-scope persona, the
 * Walker, or the Care Taker — that points at a provider or model that no longer
 * exists, grouped by the distinct broken selection so the user fixes each once.
 *
 * An empty providerId/model is treated as "not configured yet" (e.g. a freshly
 * seeded persona awaiting back-fill) rather than broken, and is skipped.
 */
export function findBrokenSelections(input: ValidationInput): BrokenSelection[] {
  const byId = new Map(input.providers.map((p) => [p.id, p]))

  const refs: { providerId: string; model: string; holder: RefHolder }[] = []
  for (const p of input.personas) {
    refs.push({
      providerId: p.providerId,
      model: p.model,
      holder: { kind: 'persona', id: p.id, name: p.name, emoji: p.emoji, color: p.color }
    })
  }
  if (input.walker) {
    refs.push({
      providerId: input.walker.providerId,
      model: input.walker.model,
      holder: { kind: 'walker', id: 'walker', name: 'Walker' }
    })
  }
  if (input.caretaker) {
    refs.push({
      providerId: input.caretaker.providerId,
      model: input.caretaker.model,
      holder: { kind: 'caretaker', id: 'caretaker', name: 'Care Taker' }
    })
  }

  const groups = new Map<string, BrokenSelection>()
  for (const r of refs) {
    if (!r.providerId) continue // unconfigured, not broken
    const provider = byId.get(r.providerId)
    let reason: BrokenReason | null = null
    if (!provider) reason = 'missing-provider'
    else if (r.model && !providerOffersModel(provider, r.model)) reason = 'missing-model'
    if (!reason) continue

    const key = `${r.providerId} ${r.model}`
    let g = groups.get(key)
    if (!g) {
      g = {
        providerId: r.providerId,
        model: r.model,
        providerName: provider?.name ?? null,
        reason,
        holders: []
      }
      groups.set(key, g)
    }
    g.holders.push(r.holder)
  }

  return [...groups.values()]
}

/** A stable signature of a broken-selection set, used to avoid re-popping the
 *  validation dialog for an issue set the user already dismissed this session.
 *  Keyed on the exact holders (kind:id), not just their count, so any change to
 *  *who* is affected re-surfaces the dialog even when the per-group count holds. */
export function brokenSignature(issues: BrokenSelection[]): string {
  return issues
    .map(
      (i) =>
        `${i.providerId} ${i.model} ${i.reason} ${i.holders
          .map((h) => `${h.kind}:${h.id}`)
          .sort()
          .join(',')}`
    )
    .sort()
    .join('|')
}
