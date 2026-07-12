import { useEffect, useMemo, useState } from 'react'
import { clsx } from 'clsx'
import { AlertTriangle, Compass, Wrench, ArrowRight, X, Loader2, Plus } from 'lucide-react'
import type { ProviderConfig } from '@shared/types'
import type { BrokenSelection, ModelRef, RefHolder } from '@shared/validation'
import { useKennel } from '../../store/useKennel'
import { Button, IconButton, Select } from '../ui'
import { ModelSelect } from '../ModelSelect'

const keyOf = (i: BrokenSelection): string => `${i.providerId} ${i.model}`

/** A sensible default replacement for a broken selection: keep the same provider
 *  if it still exists (just pick a live model), else the first provider. */
function defaultTarget(issue: BrokenSelection, providers: ProviderConfig[]): ModelRef {
  const same = providers.find((p) => p.id === issue.providerId)
  const pick = same ?? providers[0]
  if (!pick) return { providerId: '', model: '' }
  return { providerId: pick.id, model: pick.defaultModel || pick.models?.[0] || '' }
}

/**
 * Top-level "some models reference providers that no longer exist" dialog. Sits
 * ABOVE every other modal (z-[100]) so it's never hidden behind Settings or an
 * agent stage. Lists each distinct broken (provider+model) selection with the
 * personas / Walker / Care Taker that use it, and lets the user re-point each to
 * an existing provider+model — fixing any number of them in one pass. The repair
 * is project-wide (it never touches personas outside the active project).
 */
export function ModelValidationModal() {
  const open = useKennel((s) => s.validationOpen)
  const issues = useKennel((s) => s.validationIssues)
  const providers = useKennel((s) => s.state?.providers ?? [])
  const reassignModelRefs = useKennel((s) => s.reassignModelRefs)
  const dismiss = useKennel((s) => s.dismissValidation)
  const openSettings = useKennel((s) => s.openSettings)
  const pushToast = useKennel((s) => s.pushToast)

  const [targets, setTargets] = useState<Record<string, ModelRef>>({})
  const [busy, setBusy] = useState(false)

  // Seed a default target for each new issue; keep user choices; prune stale keys.
  useEffect(() => {
    setTargets((prev) => {
      const next: Record<string, ModelRef> = {}
      for (const issue of issues) {
        const k = keyOf(issue)
        next[k] = prev[k] ?? defaultTarget(issue, providers)
      }
      return next
    })
  }, [issues, providers])

  // Escape dismisses the popup. Use the CAPTURE phase so this top-most dialog wins
  // over the Walker/Care Taker stage's bubble-phase window listener underneath it
  // (otherwise Esc would tear down the stage behind this popup instead).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        dismiss()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, dismiss])

  const fixable = useMemo(
    () =>
      issues.filter((i) => {
        const t = targets[keyOf(i)]
        return t && t.providerId && t.model && !(t.providerId === i.providerId && t.model === i.model)
      }),
    [issues, targets]
  )

  if (!open || issues.length === 0) return null

  const setTarget = (k: string, patch: Partial<ModelRef>) =>
    setTargets((prev) => ({ ...prev, [k]: { ...prev[k], ...patch } }))

  const applyAll = async () => {
    if (fixable.length === 0) return
    setBusy(true)
    try {
      // Build all moves from a single snapshot and apply them in one atomic pass,
      // so a target that happens to equal another row's broken pair can't chain.
      const moves = fixable.map((issue) => ({
        from: { providerId: issue.providerId, model: issue.model },
        to: targets[keyOf(issue)]
      }))
      const switched = await reassignModelRefs(moves)
      pushToast('success', `Reassigned ${switched} reference${switched === 1 ? '' : 's'}.`)
    } catch (e) {
      pushToast('error', e instanceof Error ? e.message : 'Could not apply the fixes.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-6"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="validation-title"
    >
      <div className="absolute inset-0 bg-black/65 backdrop-blur-sm animate-fade-in" onClick={dismiss} />
      <div className="relative z-10 flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-amber/40 glass shadow-panel animate-scale-in">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-line px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber/15 text-amber">
              <AlertTriangle size={17} />
            </div>
            <div>
              <h2 id="validation-title" className="text-base font-semibold text-ink">
                {issues.length} model {issues.length === 1 ? 'reference needs' : 'references need'} attention
              </h2>
              <p className="mt-0.5 text-xs text-ink-faint">
                These personas, Walker or Care Taker point to a provider or model that no longer
                exists. Reassign each to one that does — applied to this project only.
              </p>
            </div>
          </div>
          <IconButton onClick={dismiss} aria-label="Dismiss">
            <X size={16} />
          </IconButton>
        </div>

        {/* Issue list */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 py-4">
          {providers.length === 0 ? (
            <div className="rounded-xl border border-amber/30 bg-amber/10 p-4 text-sm text-amber-soft">
              No providers are configured yet.{' '}
              <button
                className="no-drag font-medium text-ink underline-offset-2 hover:underline"
                onClick={() => {
                  dismiss()
                  openSettings('providers')
                }}
              >
                Add a provider
              </button>{' '}
              first, then re-run the check.
            </div>
          ) : (
            issues.map((issue) => {
              const k = keyOf(issue)
              const t = targets[k] ?? { providerId: '', model: '' }
              return (
                <div key={k} className="rounded-xl border border-line bg-surface/60 p-3.5">
                  {/* Broken selection + who uses it */}
                  <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                    <span className="rounded-md bg-rose/12 px-2 py-0.5 font-mono text-[12px] text-rose-soft line-through">
                      {issue.providerName ?? issue.providerId} · {issue.model || '—'}
                    </span>
                    <span className="text-[11px] text-ink-faint">
                      {issue.reason === 'missing-provider'
                        ? 'provider was deleted'
                        : `model no longer offered by ${issue.providerName}`}
                    </span>
                  </div>

                  <Holders holders={issue.holders} />

                  {/* Target picker */}
                  <div className="mt-3 flex items-center gap-2.5">
                    <ArrowRight size={15} className="shrink-0 text-ink-ghost" />
                    <div className="grid min-w-0 flex-1 grid-cols-2 gap-2">
                      <Select
                        value={t.providerId}
                        onChange={(e) => {
                          const p = providers.find((x) => x.id === e.target.value)
                          setTarget(k, {
                            providerId: e.target.value,
                            model: p?.defaultModel || p?.models?.[0] || ''
                          })
                        }}
                        className="text-[13px]"
                      >
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </Select>
                      <ModelSelect
                        providerId={t.providerId}
                        value={t.model}
                        onChange={(model) => setTarget(k, { model })}
                      />
                    </div>
                  </div>
                </div>
              )
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-line px-6 py-3.5">
          <button
            className="no-drag inline-flex items-center gap-1.5 text-xs text-ink-faint hover:text-ink-soft"
            onClick={() => {
              dismiss()
              openSettings('providers')
            }}
          >
            <Plus size={13} />
            Manage providers
          </button>
          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={dismiss} className="text-xs">
              Later
            </Button>
            <Button
              variant="primary"
              onClick={applyAll}
              disabled={busy || fixable.length === 0}
              className="text-xs"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : null}
              {fixable.length > 1 ? `Apply ${fixable.length} fixes` : 'Apply fix'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function Holders({ holders }: { holders: RefHolder[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {holders.map((h) => (
        <span
          key={`${h.kind}:${h.id}`}
          className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-[12px] text-ink-soft"
          style={
            h.color
              ? { borderColor: `${h.color}55`, background: `${h.color}12` }
              : undefined
          }
        >
          {h.kind === 'persona' ? (
            <span>{h.emoji ?? '✨'}</span>
          ) : h.kind === 'walker' ? (
            <Compass size={12} className={iconCls(h)} />
          ) : (
            <Wrench size={12} className={iconCls(h)} />
          )}
          <span className="truncate">{h.name}</span>
        </span>
      ))}
    </div>
  )
}

function iconCls(h: RefHolder): string {
  return clsx(h.kind === 'walker' ? 'text-iris-soft' : 'text-mint')
}
