import { useEffect } from 'react'
import { useKennel } from './store/useKennel'
import { TitleBar } from './components/TitleBar'
import { Welcome } from './components/Welcome'
import { Sidebar } from './components/Sidebar'
import { FlowCanvas } from './components/canvas/FlowCanvas'
import { ParkCanvas } from './components/park/ParkCanvas'
import { NodeInspector } from './components/inspector/NodeInspector'
import { RunLauncher } from './components/RunLauncher'
import { SettingsModal } from './components/settings/SettingsModal'
import { ModelValidationModal } from './components/settings/ModelValidationModal'
import { LocalSetupModal } from './components/settings/LocalSetupModal'
import { UpdateModal } from './components/UpdateModal'
import { CaretakerPanel } from './components/CaretakerPanel'
import { WalkerPanel } from './components/WalkerPanel'
import { Toasts } from './components/Toasts'
import { Spinner } from './components/ui'

export default function App() {
  const ready = useKennel((s) => s.ready)
  const project = useKennel((s) => s.state?.project ?? null)
  const selectedNodeId = useKennel((s) => s.selectedNodeId)
  const openParkId = useKennel((s) => s.openParkId)
  const openPark = useKennel((s) => (s.openParkId ? (s.state?.parks.find((p) => p.id === s.openParkId) ?? null) : null))
  const init = useKennel((s) => s.init)
  const runValidation = useKennel((s) => s.runValidation)

  // A lightweight fingerprint of every model/provider reference. Returning a
  // primitive string keeps the Zustand selector stable (no array/object footgun),
  // and it only changes when a provider, persona, Walker or Care Taker ref does —
  // exactly when the sanity check should re-run.
  const refFingerprint = useKennel((s) => {
    const st = s.state
    if (!st) return ''
    const prov = st.providers
      .map((p) => `${p.id}:${p.defaultModel ?? ''}:${(p.models ?? []).join(',')}`)
      .join('|')
    const pers = st.personas.map((p) => `${p.id}=${p.providerId}/${p.model}`).join('|')
    const w = st.walker ? `${st.walker.providerId}/${st.walker.model}` : ''
    const c = st.caretaker ? `${st.caretaker.providerId}/${st.caretaker.model}` : ''
    return `${st.project?.id ?? ''}#${prov}#${pers}#W${w}#C${c}`
  })

  useEffect(() => {
    void init()
  }, [init])

  // Re-validate references whenever a provider/persona/Walker/Care Taker changes.
  useEffect(() => {
    runValidation()
  }, [refFingerprint, runValidation])

  return (
    <div className="flex h-full flex-col">
      <TitleBar />

      {!ready ? (
        <div className="flex flex-1 items-center justify-center text-ink-faint">
          <Spinner size={20} />
        </div>
      ) : !project ? (
        <Welcome />
      ) : (
        <div className="flex min-h-0 flex-1">
          <Sidebar />
          {openParkId && openPark ? (
            <ParkCanvas park={openPark} />
          ) : (
            <>
              <div className="relative min-w-0 flex-1">
                <FlowCanvas />
              </div>
              {selectedNodeId && <NodeInspector key={selectedNodeId} />}
            </>
          )}
        </div>
      )}

      <RunLauncher />
      <SettingsModal />
      <LocalSetupModal />
      <UpdateModal />
      <CaretakerPanel />
      <WalkerPanel />
      <ModelValidationModal />
      <Toasts />
    </div>
  )
}
