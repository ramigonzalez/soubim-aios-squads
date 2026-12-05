/**
 * Connects a project page's list to the item SidePanel: `?item=` in the URL,
 * the page's visible order for ↑/↓, a fetch when a deep-linked item isn't in
 * the list, and the reversible actions (marco, done) with "Desfazer".
 * Story 13.24: after a pending item is confirmed, discarded or edited, the panel opens the
 * next pending item of the same source (list order); when none is left it stays and says so.
 */
import { useState } from 'react'
import type { ProjectItem } from '../../types/projectItem'
import type { StageInput } from '../../lib/stages'
import { nextPendingId } from '../../lib/items'
import { useItemActions } from '../../hooks/useItemActions'
import { useProjectItem } from '../../hooks/useProjectItem'
import { ItemDetailPanel } from './ItemDetailPanel'

export interface ProjectItemPanelProps {
  projectId: string
  /** Items the page has loaded (any order) */
  items: ProjectItem[]
  /** The panel's ↑/↓ order: ids as the list shows them */
  panel: ReturnType<typeof import('../../hooks/useItemPanel').useItemPanel>
  stages: StageInput[]
  canManage: boolean
  canReview: boolean
  /** The page's list has loaded: only then is a missing item fetched on its own */
  listReady: boolean
  /** Story 13.27: the meeting viewer's recording is temporarily unavailable ("Ouvir trecho" disabled) */
  recordingUnavailable?: boolean
}

export function ProjectItemPanel({ projectId, items, panel, stages, canManage, canReview, listReady, recordingUnavailable }: ProjectItemPanelProps) {
  const listed = panel.itemId ? items.find((i) => i.id === panel.itemId) : undefined
  const fetched = useProjectItem(projectId, panel.itemId, listReady && !!panel.itemId && !listed)
  const actions = useItemActions(projectId)
  const item = listed ?? fetched.data
  // the item whose source has no pending item left after its review
  const [allReviewedFor, setAllReviewedFor] = useState<string | null>(null)

  const onReviewed = (reviewed: ProjectItem) => {
    const next = nextPendingId(panel.order, items, reviewed)
    if (next) panel.open(next)
    else setAllReviewedFor(reviewed.id)
  }

  return (
    <ItemDetailPanel
      projectId={projectId}
      open={!!panel.itemId}
      item={item}
      loading={!listed && (!listReady || fetched.isLoading)}
      error={!listed && fetched.isError}
      stages={stages}
      canManage={canManage}
      canReview={canReview}
      hasPrevious={panel.hasPrevious}
      hasNext={panel.hasNext}
      onPrevious={panel.previous}
      onNext={panel.next}
      onClose={panel.close}
      onOpenItem={panel.open}
      onToggleMilestone={actions.toggleMilestone}
      onToggleDone={actions.toggleDone}
      onReviewed={onReviewed}
      allReviewed={!!item && allReviewedFor === item.id}
      recordingUnavailable={recordingUnavailable}
    />
  )
}
