import { ShieldCheck, Share2, AlertTriangle, CheckCircle2 } from 'lucide-react'
import { useKennel } from '../../store/useKennel'
import { Button, Toggle } from '../ui'

/**
 * General settings: project-wide housekeeping that doesn't belong to a specific
 * provider/persona. Today it hosts the model-reference consistency check and the
 * cross-Park sharing toggle; new app-wide settings slot in here as sections.
 */
export function GeneralPanel() {
  const project = useKennel((s) => s.state?.project ?? null)
  const issues = useKennel((s) => s.validationIssues)
  const runValidation = useKennel((s) => s.runValidation)
  const openValidation = useKennel((s) => s.validationOpen)
  const shareParkCaps = project?.shareParkCapabilities !== false
  const setShareParkCapabilities = useKennel((s) => s.setShareParkCapabilities)

  return (
    <div className="space-y-5 p-5">
      {/* Consistency check */}
      <Section
        icon={<ShieldCheck size={16} />}
        title="Model & provider consistency"
        desc="Check that every persona, the Walker and the Care Taker point to a provider and model that still exist. This runs automatically whenever you change a provider, persona, local model, Walker or Care Taker — run it here any time."
      >
        <div className="flex items-center gap-3">
          <Button variant="primary" onClick={() => runValidation({ manual: true })} className="text-sm">
            Check for inconsistencies
          </Button>
          {issues.length > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-[13px] text-amber-soft">
              <AlertTriangle size={14} />
              {issues.length} broken reference{issues.length === 1 ? '' : 's'}
              {!openValidation && (
                <button
                  className="no-drag font-medium text-ink underline-offset-2 hover:underline"
                  onClick={() => runValidation({ manual: true })}
                >
                  · review
                </button>
              )}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[13px] text-mint">
              <CheckCircle2 size={14} />
              All references valid
            </span>
          )}
        </div>
      </Section>

      {/* Cross-Park sharing */}
      <Section
        icon={<Share2 size={16} />}
        title="Parks"
        desc="Personas and processes created inside a Park can be shared across every Park in this project, or kept isolated to the Park that owns them. Applies to the current project."
      >
        <Toggle
          label="Share personas & processes across Parks"
          hint={
            shareParkCaps
              ? 'Each Park can use capabilities created in any other Park.'
              : 'Each Park only sees the capabilities it owns.'
          }
          checked={shareParkCaps}
          disabled={!project}
          onChange={(v) => void setShareParkCapabilities(v)}
        />
        {!project && (
          <p className="mt-2 text-[11px] text-ink-ghost">Open a project to change this setting.</p>
        )}
      </Section>
    </div>
  )
}

function Section({
  icon,
  title,
  desc,
  children
}: {
  icon: React.ReactNode
  title: string
  desc: string
  children: React.ReactNode
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface/50 p-4">
      <div className="mb-1 flex items-center gap-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-iris/12 text-iris-soft">
          {icon}
        </span>
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
      </div>
      <p className="mb-3 pl-9 text-[12.5px] leading-relaxed text-ink-faint">{desc}</p>
      <div className="pl-9">{children}</div>
    </div>
  )
}
