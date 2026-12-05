/**
 * Read helpers over the platform's ProjectItem (REVAMP-MAPPING §1.1): title,
 * date, lateness, consensus rows, impact level and stage. UI code uses these
 * instead of reading the raw fields, so the API shape stays in one place.
 */
import { differenceInCalendarDays } from 'date-fns'
import type { ConsensusRow, ConsensusStatus } from '../design-system'
import type { ProjectItem } from '../types/projectItem'
import { toDate } from './format'
import { stageForDate, type StageInput } from './stages'
import { timestampToSeconds } from './transcript'

/** Short headline, else the statement (V1 items only have decision_statement). */
export function itemTitle(item: ProjectItem): string {
  return item.title || item.statement || item.decision_statement || ''
}

/** When the item happened: its own date (manual items), its source date, else when it was captured. */
export function itemDate(item: ProjectItem): string {
  return item.occurred_at || item.source?.occurred_at || item.meeting_date || item.created_at
}

/** "late" = open action past its due date (README §9.1). */
export function isLate(item: ProjectItem, today: Date = new Date()): boolean {
  if (item.item_type !== 'action_item' || item.is_done || !item.due_date) return false
  const due = toDate(item.due_date)
  return !!due && differenceInCalendarDays(due, today) < 0
}

export function isOpenAction(item: ProjectItem): boolean {
  return item.item_type === 'action_item' && !item.is_done
}

const CONSENSUS: Record<string, ConsensusStatus> = {
  AGREE: 'AGREE',
  MIXED: 'MIXED',
  DISAGREE: 'DISAGREE',
  DISSENT: 'DISAGREE',
  ABSTAIN: 'ABSTAIN',
}

/** Consensus map → rows. Accepts `{status, notes}` and legacy plain-string values. */
export function consensusRows(item: ProjectItem): ConsensusRow[] {
  const map = (item.consensus ?? {}) as Record<string, unknown>
  return Object.entries(map).flatMap(([discipline, value]) => {
    const raw = typeof value === 'string' ? value : (value as { status?: string } | null)?.status
    const status = raw ? CONSENSUS[raw.toUpperCase()] : undefined
    if (!status) return []
    const notes = typeof value === 'object' && value ? (value as { notes?: string | null }).notes ?? null : null
    return [{ discipline, status, notes }]
  })
}

/** Impact level shown by ImpactIndicator: the AI's risk level. */
export function impactLevel(item: ProjectItem): 'low' | 'medium' | 'high' | null {
  return item.impacts?.risk_level ?? null
}

/** Impact rows by kind (the platform stores cost / timeline / scope, not per discipline). */
export function impactRows(item: ProjectItem): { kind: 'cost' | 'timeline' | 'scope' | 'areas'; text: string }[] {
  const impacts = item.impacts
  if (!impacts) return []
  const rows: { kind: 'cost' | 'timeline' | 'scope' | 'areas'; text: string }[] = []
  if (impacts.cost_impact) rows.push({ kind: 'cost', text: impacts.cost_impact })
  if (impacts.timeline_impact) rows.push({ kind: 'timeline', text: impacts.timeline_impact })
  if (impacts.scope_impact) rows.push({ kind: 'scope', text: impacts.scope_impact })
  if (impacts.affected_areas?.length) rows.push({ kind: 'areas', text: impacts.affected_areas.join(', ') })
  return rows
}

/** Items have no stage of their own: the stage whose dates contain the item date. */
export function itemStage<T extends StageInput>(item: ProjectItem, stages: T[]): T | null {
  return stageForDate(stages, itemDate(item))
}

/** Story 13.29: why a milestone stays out of the public link. */
export type PublicLinkExclusion = 'no_meeting' | 'internal_meeting' | 'pending'

/**
 * Story 13.29: null when the item shows on the public milestone link, else why not. Mirrors the
 * backend's `public_items_filter()` (decision-log-backend/app/services/access.py): only approved
 * items of a shared meeting leave the organization. Keep the two in step.
 *
 * Order: an item without a meeting can never appear, so that reason wins; then the meeting's
 * visibility; then review. Missing `review_status` means approved (the API defaults it).
 * Rejected items never reach the project lists, so "not approved" reads as pending.
 */
export function publicLinkExclusion(item: ProjectItem): PublicLinkExclusion | null {
  if (!item.source) return 'no_meeting'
  if (item.source.visibility !== 'shared') return 'internal_meeting'
  if ((item.review_status ?? 'approved') !== 'approved') return 'pending'
  return null
}

/** Newest first (ties: newest capture first). */
export function byDateDesc(a: ProjectItem, b: ProjectItem): number {
  return itemDate(b).localeCompare(itemDate(a)) || b.created_at.localeCompare(a.created_at)
}

/**
 * Story 13.26: the order of a meeting's items, by their moment in it (`timestamp`), earliest
 * first; items without one go last. Ties: created_at, then id. Depends on nothing a review or
 * a star changes, so the order never moves.
 */
export function byMeetingMoment(a: ProjectItem, b: ProjectItem): number {
  const ta = timestampToSeconds(a.timestamp)
  const tb = timestampToSeconds(b.timestamp)
  if (ta !== tb) {
    if (ta === null) return 1
    if (tb === null) return -1
    return ta - tb
  }
  return a.created_at.localeCompare(b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/**
 * Story 13.24 auto-advance: the next pending item of the same source as `current`, in the
 * panel's order (`order` = ids as the list shows them), wrapping to the start. Null when none is left.
 */
export function nextPendingId(order: string[], items: ProjectItem[], current: ProjectItem): string | null {
  const byId = new Map(items.map((i) => [i.id, i]))
  const sourceId = current.source?.id ?? null
  const start = order.indexOf(current.id)
  const ordered = start < 0 ? order : [...order.slice(start + 1), ...order.slice(0, start)]
  const next = ordered.find((id) => {
    const other = byId.get(id)
    return !!other && other.id !== current.id && other.review_status === 'pending' && (other.source?.id ?? null) === sourceId
  })
  return next ?? null
}

export interface ExcerptLine {
  time?: string
  speaker?: string
  text: string
}

/** Split a source excerpt ("M:SS - Speaker: text", one turn per line); other lines stay plain text. */
export function parseExcerpt(excerpt: string | null | undefined): ExcerptLine[] {
  return (excerpt ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*([^:]+?):\s*(.*)$/)
      return m ? { time: m[1], speaker: m[2], text: m[3] } : { text: l }
    })
}
