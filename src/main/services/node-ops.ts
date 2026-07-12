import { store } from './store'
import { archiveNodeRef, checkoutCommit } from './git'

/**
 * Delete a main-canvas node and all of its descendants. Deletion is ARCHIVAL, not
 * destructive: each removed node is kept as a tombstone (full record retained),
 * its commit is moved to refs/kennel/archived/<id> so it survives GC, and its
 * activity log is left on disk — so the run stays fully recoverable/inspectable
 * after deletion (traceability must not be silently shreddable). Park nodes also
 * drop their live workflow records. If the active (checked-out) node is removed,
 * the working tree falls back to the root. Returns false for root/unknown nodes.
 */
export async function deleteCanvasNode(nodeId: string): Promise<boolean> {
  const project = store.getProject()
  const node = store.getNode(nodeId)
  if (!project || !node || node.kind === 'root') return false

  const nodes = store.getNodes()
  const toDelete = new Set<string>([nodeId])
  let grew = true
  while (grew) {
    grew = false
    for (const n of nodes) {
      if (n.parentId && toDelete.has(n.parentId) && !toDelete.has(n.id)) {
        toDelete.add(n.id)
        grew = true
      }
    }
  }

  const deletedRecords = nodes.filter((n) => toDelete.has(n.id))
  // Retain provenance BEFORE removing the live records.
  store.archiveNodes(deletedRecords, Date.now())
  for (const n of deletedRecords) {
    if (store.getPark(n.id)) store.deletePark(n.id)
    // Keep the commit recoverable under refs/kennel/archived/<id>; keep the
    // activity log on disk (do NOT delete it).
    await archiveNodeRef(project.path, n.id, n.commit)
  }
  store.replaceNodes(nodes.filter((n) => !toDelete.has(n.id)))

  // If the focused (collapse anchor) node was deleted, clear the collapse.
  if (project.focusedNodeId && toDelete.has(project.focusedNodeId)) {
    store.setFocusedNode(null)
  }

  if (toDelete.has(project.activeNodeId)) {
    const root = store.getNode(project.rootNodeId)
    if (root) {
      await checkoutCommit(project.path, root.commit)
      store.setActiveNode(root.id)
    }
  }
  return true
}
