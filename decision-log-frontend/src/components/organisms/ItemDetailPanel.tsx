/**
 * Item detail in the 480 px SidePanel (README §5.5, COMPONENTS.md → ItemDetailPanel).
 * Replaces the old modal. Opens from any project list via `?item=`, keeps the
 * list visible, ↑/↓ walk the list's visible order, Esc closes, M toggles marco,
 * X toggles done. Empty sections are not rendered.
 * Phones (README §7): full screen with ‹ back, type, marco and copy link on top, a 44 px
 * "▶ Ouvir trecho", a "Concluir ação" toggle for actions and "↑ Anterior / Próximo ↓" below.
 * Story 13.24 review flow: a pending item shows reviewers only the fields that matter for its
 * type (the rest under "Mais detalhes"); deciding opens the next pending item (`onReviewed`);
 * C / E / D confirm, edit and discard, J / K walk the list like ↓ / ↑.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  Badge,
  Button,
  ConsensusList,
  DisciplineList,
  DisciplineMarker,
  DueBadge,
  ErrorState,
  Field,
  IconButton,
  Icons,
  ImpactIndicator,
  InfoTip,
  Input,
  ItemTypeBadge,
  ItemTypeIcon,
  KeyValueList,
  MilestoneStar,
  SidePanel,
  SkeletonRows,
  SourceIcon,
  Tab,
  Tabs,
  TabsContent,
  TabsList,
  Textarea,
  useIsMobile,
  useToast,
} from '../../design-system'
import { useEditReviewedItem, useRestoreOriginal, useReviewItem, type ItemEdits } from '../../hooks/useItemReview'
import { useSimilarItems } from '../../hooks/useSimilarItems'
import { formatDay, formatFullDate, formatClock, parseClock } from '../../lib/format'
import { consensusRows, impactLevel, impactRows, itemDate, itemStage, itemTitle, parseExcerpt } from '../../lib/items'
import type { StageInput } from '../../lib/stages'
import type { ProjectItem, ReviewStatus } from '../../types/projectItem'

export interface ItemDetailPanelProps {
  projectId: string
  open: boolean
  item: ProjectItem | undefined
  loading?: boolean
  error?: boolean
  stages: StageInput[]
  /** owning organization's owner/admin: milestones */
  canManage: boolean
  /** owning organization's reviewers: approve / reject / edit */
  canReview: boolean
  hasPrevious: boolean
  hasNext: boolean
  onPrevious: () => void
  onNext: () => void
  onClose: () => void
  onOpenItem: (itemId: string) => void
  onToggleMilestone: (item: ProjectItem) => void
  onToggleDone: (item: ProjectItem) => void
  /** Story 13.24: a pending item was confirmed, discarded or edited (the page opens the next pending one) */
  onReviewed?: (item: ProjectItem) => void
  /** Story 13.24: no pending item is left in this item's source */
  allReviewed?: boolean
  /** Story 13.27: the meeting viewer's recording is temporarily unavailable: "Ouvir trecho" is disabled */
  recordingUnavailable?: boolean
}

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/** Which review choices an item offers (the same rules for the buttons and the C / E / D keys). */
function reviewChoices(item: ProjectItem) {
  const status = item.review_status ?? 'approved'
  // approved items nobody reviewed (manual, older) only offer the Editar shortcut
  const full = !(status === 'approved' && !item.is_edited && !item.reviewed_by)
  return { status, full, confirm: full && status !== 'approved', discard: full && status !== 'rejected' }
}

/** Story 13.24: a reviewer is deciding on this item, so the panel shows the review layout. */
const isReviewing = (item: ProjectItem, canReview: boolean) => canReview && item.review_status === 'pending'

type ReviewControls = ReturnType<typeof useReviewControls>

/**
 * Review mutations and the edit mode, owned by the panel so the C / E / D keys and the
 * review block share them. Deciding on a pending item calls `onReviewed` (auto-advance).
 */
function useReviewControls(projectId: string, item: ProjectItem | undefined, onReviewed?: (item: ProjectItem) => void) {
  const review = useReviewItem(projectId)
  const edit = useEditReviewedItem(projectId)
  const restore = useRestoreOriginal(projectId)
  const [editing, setEditing] = useState(false)
  // the latest callback: it runs after the request, when the URL may have changed
  const reviewed = useRef(onReviewed)
  reviewed.current = onReviewed

  useEffect(() => setEditing(false), [item?.id])

  const busy = review.isLoading || edit.isLoading || restore.isLoading
  const advance = (target: ProjectItem) => {
    if (target.review_status === 'pending') reviewed.current?.(target)
  }

  return {
    editing,
    busy,
    saving: edit.isLoading,
    failed: review.isError || edit.isError || restore.isError,
    startEdit: () => setEditing(true),
    cancelEdit: () => setEditing(false),
    decide: (status: ReviewStatus) => {
      if (!item || busy) return
      const target = item
      review.mutate(
        { itemId: target.id, status },
        {
          onSuccess: () => {
            if (status !== 'pending') advance(target)
          },
        },
      )
    },
    save: (edits: ItemEdits) => {
      if (!item) return
      const target = item
      edit.mutate(
        { itemId: target.id, edits },
        {
          onSuccess: () => {
            setEditing(false)
            advance(target)
          },
        },
      )
    },
    restore: () => item && restore.mutate({ itemId: item.id }),
  }
}

export function ItemDetailPanel(props: ItemDetailPanelProps) {
  const { t } = useTranslation('project')
  const { projectId, open, item, loading, error, onClose, onPrevious, onNext, hasPrevious, hasNext, canManage, canReview, onToggleMilestone, onToggleDone, onReviewed } = props
  const [tab, setTab] = useState('overview')
  const mobile = useIsMobile()
  const toast = useToast()
  const controls = useReviewControls(projectId, item, onReviewed)
  const containerRef = useRef<HTMLDivElement>(null)

  // a new item opens on its overview tab
  useEffect(() => setTab('overview'), [item?.id])

  // after an auto-advance the focused button may be gone: keep focus in the panel so the keys still work
  const itemId = item?.id
  useEffect(() => {
    if (open && itemId && document.activeElement === document.body) containerRef.current?.focus()
  }, [open, itemId])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (typing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
    const choices = item && canReview && !controls.editing && !controls.busy ? reviewChoices(item) : null
    if ((key === 'ArrowUp' || key === 'k') && hasPrevious) {
      event.preventDefault()
      onPrevious()
    } else if ((key === 'ArrowDown' || key === 'j') && hasNext) {
      event.preventDefault()
      onNext()
    } else if (key === 'm' && item && canManage) {
      onToggleMilestone(item)
    } else if (key === 'x' && item?.item_type === 'action_item') {
      onToggleDone(item)
    } else if (key === 'c' && choices?.confirm) {
      event.preventDefault()
      controls.decide('approved')
    } else if (key === 'd' && choices?.discard) {
      event.preventDefault()
      controls.decide('rejected')
    } else if (key === 'e' && choices) {
      // preventDefault: the "e" must not land in the field the form focuses
      event.preventDefault()
      controls.startEdit()
    }
  }

  const Up = Icons.previous
  const Down = Icons.next
  const Close = Icons.close
  const level = item ? impactLevel(item) : null

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href)
      toast.show({ message: t('panel.linkCopied'), tone: 'neutral' })
    } catch {
      toast.show({ message: t('panel.copyError'), tone: 'error' })
    }
  }

  const header = mobile ? (
    <div className="flex min-h-14 items-center gap-1 border-b border-line-soft px-2">
      <IconButton label={t('panel.back')} icon={<Icons.back />} size="touch" variant="ghost" onClick={onClose} />
      {item && <ItemTypeBadge type={item.item_type} className="text-body" />}
      {item && <InfoTip label={t('panel.typeInfoLabel')} content={t(`panel.typeInfo.${item.item_type}`)} side="bottom" />}
      {level === 'high' && <Badge tone="danger">{t('ui:impact.high')}</Badge>}
      <span className="ml-auto flex items-center">
        {item && (canManage || item.is_milestone) && (
          <span className="flex h-11 w-11 items-center justify-center">
            <MilestoneStar pressed={item.is_milestone} onToggle={canManage ? () => onToggleMilestone(item) : undefined} size="panel" />
          </span>
        )}
        <IconButton label={t('panel.copyLink')} icon={<Icons.link />} size="touch" variant="ghost" onClick={() => void copyLink()} />
      </span>
    </div>
  ) : (
    <div className="flex items-center gap-2 border-b border-line-soft px-5 py-3.5">
      {item && <ItemTypeBadge type={item.item_type} />}
      {item && <InfoTip label={t('panel.typeInfoLabel')} content={t(`panel.typeInfo.${item.item_type}`)} side="bottom" />}
      {level === 'high' && <Badge tone="danger">{t('ui:impact.high')}</Badge>}
      <span className="ml-auto flex items-center gap-1">
        {item && (canManage || item.is_milestone) && (
          <MilestoneStar pressed={item.is_milestone} onToggle={canManage ? () => onToggleMilestone(item) : undefined} size="panel" />
        )}
        <IconButton label={t('panel.previous')} icon={<Up />} size="sm" variant="ghost" disabled={!hasPrevious} onClick={onPrevious} />
        <IconButton label={t('panel.next')} icon={<Down />} size="sm" variant="ghost" disabled={!hasNext} onClick={onNext} />
        <IconButton label={t('panel.close')} icon={<Close />} size="sm" variant="ghost" onClick={onClose} />
      </span>
    </div>
  )

  return (
    <SidePanel open={open} onOpenChange={(value) => !value && onClose()} title={item ? itemTitle(item) : t('panel.title')}>
      <div ref={containerRef} tabIndex={-1} className="flex h-full min-h-0 flex-col outline-none" onKeyDown={onKeyDown}>
        {header}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading && <SkeletonRows rows={6} className="p-5" />}
          {error && !loading && <ErrorState title={t('panel.loadError')} text={t('panel.notFound')} />}
          {item && !loading && (
            <ItemBody {...props} item={item} tab={tab} onTabChange={setTab} mobile={mobile} controls={controls} />
          )}
        </div>
        {mobile && (
          <div className="grid grid-cols-2 gap-3 border-t border-line-soft px-4 pb-safe-footer pt-3">
            <Button size="lg" icon={<Icons.arrowUp />} disabled={!hasPrevious} onClick={onPrevious}>
              {t('panel.previousShort')}
            </Button>
            <Button size="lg" disabled={!hasNext} onClick={onNext}>
              {t('panel.nextShort')}
              <Icons.arrowDown aria-hidden />
            </Button>
          </div>
        )}
      </div>
    </SidePanel>
  )
}

function ItemBody({
  projectId,
  item,
  stages,
  canReview,
  tab,
  onTabChange,
  onOpenItem,
  onToggleDone,
  mobile,
  controls,
  allReviewed,
  recordingUnavailable,
}: ItemDetailPanelProps & { item: ProjectItem; tab: string; onTabChange: (tab: string) => void; mobile: boolean; controls: ReviewControls }) {
  const { t } = useTranslation(['project', 'common'])
  // Story 13.24: while a reviewer decides, the review block holds the item's fields, so the
  // overview tab (why, consensus, impacts) would only repeat them
  const reviewing = isReviewing(item, canReview)
  const shownTab = reviewing && tab === 'overview' ? 'excerpt' : tab
  const similar = useSimilarItems(projectId, shownTab === 'similar' ? item.id : null)
  const seconds = parseClock(item.timestamp)
  const isMeeting = item.source?.type === 'meeting' && !!item.source.id
  const meetingHref = isMeeting ? `/projects/${projectId}/meetings/${item.source!.id}${seconds != null ? `?t=${seconds}` : ''}` : null
  const stage = itemStage(item, stages)
  const consensus = consensusRows(item)
  const impacts = impactRows(item)
  const level = impactLevel(item)
  const hasOverview = !!(item.why || item.causation || consensus.length || impacts.length || level)
  const Play = Icons.play

  return (
    <div className="flex flex-col gap-5 p-5">
      <div className="flex flex-col gap-3">
        <div className="flex items-start gap-2">
          {item.item_type === 'action_item' && (
            <span className="mt-1.5">
              <ItemTypeIcon type="action_item" done={item.is_done} onToggleDone={() => onToggleDone(item)} />
            </span>
          )}
          <h2 className={item.is_done ? 'text-h2 text-ink-3 line-through' : 'text-h2 text-ink'}>{itemTitle(item)}</h2>
        </div>
        {item.title && item.statement && item.statement !== item.title && <p className="text-body text-ink-soft">{item.statement}</p>}
        {item.affected_disciplines.length > 0 && (
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {item.affected_disciplines.map((d) => (
              <DisciplineMarker key={d} discipline={d} size="md" label="name" />
            ))}
          </div>
        )}
        <KeyValueList
          items={[
            // while reviewing, who / owner / due sit in the review block
            { label: t('panel.who'), value: reviewing ? null : item.who },
            { label: t('panel.owner'), value: !reviewing && item.item_type === 'action_item' ? item.owner : null },
            {
              label: t('panel.origin'),
              value: (
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <SourceIcon type={item.source?.type ?? item.source_type} />
                  <span className="min-w-0">
                    {[item.source?.title, formatFullDate(itemDate(item))].filter(Boolean).join(' · ')}
                  </span>
                </span>
              ),
            },
            {
              label: t('panel.recording'),
              value:
                !mobile && meetingHref && seconds != null ? (
                  recordingUnavailable ? (
                    // Story 13.27: not a link while the recording is unavailable
                    <span aria-disabled="true" title={t('panel.listenUnavailable')} className="inline-flex items-center gap-1.5 font-medium text-ink-3">
                      <Play className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                      <span className="font-mono text-mono">{formatClock(seconds)}</span>
                      {t('panel.listen')}
                    </span>
                  ) : (
                    <Link to={meetingHref} className="inline-flex items-center gap-1.5 font-medium text-accent hover:text-accent-strong">
                      <Play className="h-4 w-4" strokeWidth={1.75} aria-hidden />
                      <span className="font-mono text-mono">{formatClock(seconds)}</span>
                      {t('panel.listen')}
                    </Link>
                  )
                ) : null,
            },
            { label: t('panel.due'), value: !reviewing && item.item_type === 'action_item' && item.due_date ? <DueBadge due={item.due_date} done={item.is_done} /> : null },
            { label: t('panel.stage'), value: stage?.name ?? null },
            {
              label: t('panel.addedBy'),
              value: item.created_by_name ? (
                <span className="inline-flex items-center gap-2">
                  {item.created_by_name}
                  {item.created_by_external && <Badge>{t('common:external.badge')}</Badge>}
                </span>
              ) : null,
            },
          ]}
        />
      </div>

      {mobile && meetingHref && seconds != null && !recordingUnavailable && (
        <Button asChild size="lg" className="w-full text-accent">
          <Link to={meetingHref}>
            <Play aria-hidden />
            {t('panel.listenExcerpt', { time: formatClock(seconds) })}
          </Link>
        </Button>
      )}
      {mobile && meetingHref && seconds != null && recordingUnavailable && (
        <Button size="lg" className="w-full" disabled title={t('panel.listenUnavailable')}>
          <Play aria-hidden />
          {t('panel.listenExcerpt', { time: formatClock(seconds) })}
        </Button>
      )}
      {mobile && item.item_type === 'action_item' && (
        <Button size="lg" className="w-full" aria-pressed={item.is_done} icon={item.is_done ? <Icons.actionDone /> : <Icons.actionOpen />} onClick={() => onToggleDone(item)}>
          {item.is_done ? t('panel.reopen') : t('panel.markDone')}
        </Button>
      )}

      <ReviewBlock item={item} canReview={canReview} reviewing={reviewing} mobile={mobile} controls={controls} allReviewed={!!allReviewed} />

      <Tabs value={shownTab} onValueChange={onTabChange}>
        {/* the ⓘ sits outside the tablist (only tabs belong there), drawn on the same underline */}
        <div className="flex items-center gap-1.5 border-b border-line-soft">
          <TabsList className="border-b-0">
            {!reviewing && <Tab value="overview">{t('panel.tabs.overview')}</Tab>}
            <Tab value="excerpt">{t('panel.tabs.excerpt')}</Tab>
            <Tab value="similar" count={similar.data?.length}>
              {t('panel.tabs.similar')}
            </Tab>
          </TabsList>
          <InfoTip label={t('panel.similarInfoLabel')} content={t('panel.similarInfo')} />
        </div>

        <TabsContent value="overview" className="flex flex-col gap-5 pt-4">
          {item.why && (
            <Section label={t('panel.why')}>
              <p className="font-serif text-reading text-ink [text-wrap:pretty]">{item.why}</p>
            </Section>
          )}
          {item.causation && (
            <Section label={t('panel.causation')}>
              <p className="text-body text-ink-soft [text-wrap:pretty]">{item.causation}</p>
            </Section>
          )}
          {consensus.length > 0 && <ConsensusList rows={consensus} />}
          {(impacts.length > 0 || level) && (
            <Section label={t('panel.impacts')}>
              {level && <ImpactIndicator level={level} />}
              {impacts.length > 0 && (
                <KeyValueList boxed items={impacts.map((row) => ({ label: t(`panel.impactKinds.${row.kind}`), value: row.text }))} />
              )}
            </Section>
          )}
          {!hasOverview && <p className="text-small text-ink-2">{t('panel.sparse')}</p>}
        </TabsContent>

        <TabsContent value="excerpt" className="flex flex-col gap-3 pt-4">
          <Excerpt item={item} meetingHref={meetingHref} />
        </TabsContent>

        <TabsContent value="similar" className="flex flex-col gap-3 pt-4">
          {similar.isLoading && <SkeletonRows rows={3} rowClassName="h-row-2" />}
          {similar.isError && <ErrorState title={t('panel.similarError')} onRetry={() => void similar.refetch()} className="py-4" />}
          {similar.data?.length === 0 && <p className="text-small text-ink-3">{t('panel.similarEmpty')}</p>}
          {similar.data && similar.data.length > 0 && (
            <ul className="overflow-hidden rounded-lg border border-line">
              {similar.data.map((other) => (
                <li key={other.id}>
                  <button
                    type="button"
                    onClick={() => onOpenItem(other.id)}
                    className="grid w-full grid-cols-icon-row items-center gap-3 border-b border-line-soft px-3 py-2.5 text-left last:border-b-0 hover:bg-surface-2"
                  >
                    <ItemTypeIcon type={other.item_type} done={other.is_done} />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-body font-medium text-ink">{itemTitle(other)}</span>
                      <span className="truncate text-caption text-ink-2">
                        {[t(`labels:itemType.${other.item_type}`), t(`panel.reasons.${other.reason}`), formatDay(itemDate(other))].join(' · ')}
                      </span>
                    </span>
                    <DisciplineList disciplines={other.affected_disciplines} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-label uppercase text-ink-2">{label}</h3>
      {children}
    </section>
  )
}

function Excerpt({ item, meetingHref }: { item: ProjectItem; meetingHref: string | null }) {
  const { t } = useTranslation(['project', 'labels'])
  const lines = parseExcerpt(item.source_excerpt)
  const Video = Icons.meetings
  const kind = item.source?.type ?? item.source_type
  return (
    <>
      <p className="flex items-center gap-1.5 text-small font-semibold text-ink">
        <SourceIcon type={kind} />
        {[t(`labels:sourceType.${kind}`), item.source?.title].filter(Boolean).join(' · ')}
      </p>
      {lines.length === 0 ? (
        <p className="text-small text-ink-3">{t('panel.excerptEmpty')}</p>
      ) : (
        <div className="flex flex-col rounded-md bg-surface-2">
          {lines.map((line, i) => (
            <div key={i} className="grid grid-cols-excerpt gap-2 px-3 py-2">
              <span className="font-mono text-mono-sm text-ink-3">{line.time ?? ''}</span>
              <p className="text-body text-ink">
                {line.speaker && <span className="font-semibold">{line.speaker}: </span>}
                {line.text}
              </p>
            </div>
          ))}
        </div>
      )}
      {meetingHref && (
        <Button asChild className="self-start">
          <Link to={meetingHref}>
            <Video className="h-4 w-4" strokeWidth={1.75} aria-hidden />
            {t('panel.openMeeting')}
          </Link>
        </Button>
      )}
    </>
  )
}

type FieldKey = 'who' | 'owner' | 'due' | 'why' | 'causation' | 'consensus' | 'impacts'

/** Story 13.24: the fields a reviewer checks per type (the statement is the panel's text for every type). */
const TYPE_FIELDS: Record<ProjectItem['item_type'], FieldKey[]> = {
  decision: ['who', 'why', 'consensus', 'impacts'],
  action_item: ['owner', 'due'],
  topic: [],
  idea: [],
  information: [],
}
const ALL_FIELDS: FieldKey[] = ['who', 'owner', 'due', 'why', 'causation', 'consensus', 'impacts']

function hasField(item: ProjectItem, key: FieldKey): boolean {
  switch (key) {
    case 'who':
      return !!item.who
    case 'owner':
      return !!item.owner
    case 'due':
      return !!item.due_date
    case 'why':
      return !!item.why
    case 'causation':
      return !!item.causation
    case 'consensus':
      return consensusRows(item).length > 0
    case 'impacts':
      return impactRows(item).length > 0 || !!impactLevel(item)
  }
}

/** The fields to check for the item's type, and the other non-empty ones ("Mais detalhes"). */
function reviewFields(item: ProjectItem): { main: FieldKey[]; more: FieldKey[] } {
  const typed = TYPE_FIELDS[item.item_type] ?? []
  return {
    main: typed.filter((key) => hasField(item, key)),
    more: ALL_FIELDS.filter((key) => !typed.includes(key) && hasField(item, key)),
  }
}

/** Read-only item fields, in a fixed order: who / owner / due as rows, then why, causation, consensus, impacts. */
function ItemFields({ item, keys }: { item: ProjectItem; keys: FieldKey[] }) {
  const { t } = useTranslation('project')
  const show = (key: FieldKey) => keys.includes(key)
  const impacts = impactRows(item)
  const level = impactLevel(item)
  return (
    <div className="flex flex-col gap-4">
      <KeyValueList
        items={[
          { label: t(item.item_type === 'decision' ? 'panel.whoDecided' : 'panel.who'), value: show('who') ? item.who : null },
          { label: t('panel.owner'), value: show('owner') ? item.owner : null },
          { label: t('panel.due'), value: show('due') && item.due_date ? <DueBadge due={item.due_date} done={item.is_done} /> : null },
        ]}
      />
      {show('why') && (
        <Section label={t('panel.why')}>
          <p className="font-serif text-reading text-ink [text-wrap:pretty]">{item.why}</p>
        </Section>
      )}
      {show('causation') && (
        <Section label={t('panel.causation')}>
          <p className="text-body text-ink-soft [text-wrap:pretty]">{item.causation}</p>
        </Section>
      )}
      {show('consensus') && <ConsensusList rows={consensusRows(item)} />}
      {show('impacts') && (
        <Section label={t('panel.impacts')}>
          {level && <ImpactIndicator level={level} />}
          {impacts.length > 0 && <KeyValueList boxed items={impacts.map((row) => ({ label: t(`panel.impactKinds.${row.kind}`), value: row.text }))} />}
        </Section>
      )}
    </div>
  )
}

/**
 * Story 12.6 review, in the panel: status, the AI original, and three equal choices (Story 13.22):
 * Confirmar (primary), Editar (saving confirms) and Descartar; "Voltar para pendente" only on
 * confirmed or discarded items.
 * Story 13.24: while a reviewer decides on a pending item, the fields that matter for its type sit
 * above the choices and the other fields under "Mais detalhes"; the edit form splits its fields the
 * same way. Desktop buttons show their C / E / D keys.
 */
function ReviewBlock({
  item,
  canReview,
  reviewing,
  mobile,
  controls,
  allReviewed,
}: {
  item: ProjectItem
  canReview: boolean
  reviewing: boolean
  mobile: boolean
  controls: ReviewControls
  allReviewed: boolean
}) {
  const { t } = useTranslation('project')
  const [showOriginal, setShowOriginal] = useState(false)
  const [showMore, setShowMore] = useState(false)
  const { status, full, confirm, discard } = reviewChoices(item)
  const { editing, busy } = controls
  const original = item.original
  const key = (letter: string) => (mobile ? undefined : letter)

  useEffect(() => {
    setShowOriginal(false)
    setShowMore(false)
  }, [item.id])

  // items nobody reviewed that are approved anyway (manual, older) need no review block
  if (!full && !editing) {
    if (!canReview) return null
    return (
      <div>
        <Button size="sm" variant="ghost" icon={<Icons.manual />} onClick={controls.startEdit}>
          {t('panel.review.edit')}
        </Button>
      </div>
    )
  }
  if (!canReview && !original && status === 'approved') return null

  const confirmedEdited = status === 'approved' && item.is_edited
  const statusLabel = t(confirmedEdited ? 'panel.review.approvedEdited' : `panel.review.${status}`)
  const fields = reviewing && !editing ? reviewFields(item) : null
  const MoreIcon = showMore ? Icons.previous : Icons.dropdown

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-line px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1">
          <h3 className="text-label uppercase text-ink-2">{t('panel.review.label')}</h3>
          <InfoTip label={t('panel.review.infoLabel')} content={t('panel.review.info')} />
        </span>
        <Badge tone={status === 'pending' ? 'warning' : status === 'rejected' ? 'muted' : 'success'}>{statusLabel}</Badge>
        {item.is_edited && !confirmedEdited && <Badge tone="accent">{t('panel.review.edited')}</Badge>}
        {item.reviewed_by_name && status !== 'pending' && (
          <span className="text-caption text-ink-2">{t('panel.review.by', { status: statusLabel, name: item.reviewed_by_name })}</span>
        )}
      </div>

      {fields && fields.main.length > 0 && <ItemFields item={item} keys={fields.main} />}

      {canReview && !editing && (
        <div className="flex flex-col gap-2">
          {/* same size and weight for Editar and Descartar; they share the row equally */}
          <div className="flex flex-wrap gap-2">
            {confirm && (
              <Button size="sm" variant="primary" className="flex-1" icon={<Icons.check />} shortcut={key('C')} aria-keyshortcuts="C" disabled={busy} onClick={() => controls.decide('approved')}>
                {t('panel.review.confirm')}
              </Button>
            )}
            <Button size="sm" variant="secondary" className="flex-1" icon={<Icons.manual />} shortcut={key('E')} aria-keyshortcuts="E" disabled={busy} onClick={controls.startEdit}>
              {t('panel.review.edit')}
            </Button>
            {discard && (
              <Button size="sm" variant="secondary" className="flex-1" icon={<Icons.close />} shortcut={key('D')} aria-keyshortcuts="D" disabled={busy} onClick={() => controls.decide('rejected')}>
                {t('panel.review.discard')}
              </Button>
            )}
          </div>
          {status !== 'pending' && (
            <Button size="sm" variant="ghost" className="self-start" disabled={busy} onClick={() => controls.decide('pending')}>
              {t('panel.review.backToPending')}
            </Button>
          )}
        </div>
      )}

      {canReview && editing && <EditForm item={item} saving={controls.saving} onSave={controls.save} onCancel={controls.cancelEdit} />}

      {fields && fields.more.length > 0 && (
        <div className="flex flex-col gap-3">
          <Button size="sm" variant="link" className="self-start" icon={<MoreIcon />} aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
            {t(showMore ? 'panel.review.lessDetails' : 'panel.review.moreDetails')}
          </Button>
          {showMore && <ItemFields item={item} keys={fields.more} />}
        </div>
      )}

      {original && (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap gap-3">
            <Button size="sm" variant="link" aria-expanded={showOriginal} onClick={() => setShowOriginal(!showOriginal)}>
              {showOriginal ? t('panel.review.hideOriginal') : t('panel.review.showOriginal')}
            </Button>
            {canReview && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={controls.restore}>
                {t('panel.review.restore')}
              </Button>
            )}
          </div>
          {showOriginal && (
            <KeyValueList
              boxed
              variant="wide"
              items={[
                { label: t('panel.review.fields.title'), value: original.title },
                { label: t('panel.review.fields.statement'), value: original.statement },
                { label: t('panel.review.fields.why'), value: original.why },
                { label: t('panel.review.fields.owner'), value: original.owner },
                { label: t('panel.review.fields.due'), value: original.due_date ? formatFullDate(original.due_date) : null },
              ]}
            />
          )}
        </div>
      )}
      {allReviewed && (
        <p role="status" className="flex items-center gap-1.5 text-caption text-ink-2">
          <Icons.check className="h-3.5 w-3.5 text-success" strokeWidth={1.75} aria-hidden />
          {t(item.source?.type === 'meeting' ? 'panel.review.allReviewedMeeting' : 'panel.review.allReviewedSource')}
        </p>
      )}
      {controls.failed && <p className="text-caption text-danger-ink">{t('panel.review.error')}</p>}
    </section>
  )
}

/**
 * Edit form (saving confirms the item). Story 13.24: the type's editable fields first; the others
 * (title, and "why" outside decisions) under "Mais detalhes", still sent unchanged on save.
 */
function EditForm({ item, saving, onSave, onCancel }: { item: ProjectItem; saving: boolean; onSave: (edits: ItemEdits) => void; onCancel: () => void }) {
  const { t } = useTranslation('project')
  const [form, setForm] = useState(() => ({
    title: item.title ?? '',
    statement: item.statement,
    why: item.why ?? '',
    owner: item.owner ?? '',
    due: item.due_date ? item.due_date.slice(0, 10) : '',
  }))
  const [showMore, setShowMore] = useState(false)
  const decision = item.item_type === 'decision'
  const MoreIcon = showMore ? Icons.previous : Icons.dropdown
  const why = (
    <Field label={t('panel.review.fields.why')}>
      <Textarea value={form.why} onChange={(e) => setForm({ ...form, why: e.target.value })} />
    </Field>
  )

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault()
        onSave({ title: form.title || null, statement: form.statement, why: form.why, owner: form.owner || null, due_date: form.due || null })
      }}
    >
      <Field label={t('panel.review.fields.statement')} error={form.statement.trim() ? undefined : t('panel.review.statementRequired')}>
        <Textarea autoFocus value={form.statement} onChange={(e) => setForm({ ...form, statement: e.target.value })} />
      </Field>
      {decision && why}
      {item.item_type === 'action_item' && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('panel.review.fields.owner')}>
            <Input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} />
          </Field>
          <Field label={t('panel.review.fields.due')}>
            <Input type="date" value={form.due} onChange={(e) => setForm({ ...form, due: e.target.value })} />
          </Field>
        </div>
      )}
      <Button size="sm" variant="link" className="self-start" icon={<MoreIcon />} aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
        {t(showMore ? 'panel.review.lessDetails' : 'panel.review.moreDetails')}
      </Button>
      {showMore && (
        <>
          <Field label={t('panel.review.fields.title')}>
            <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </Field>
          {!decision && why}
        </>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="primary" loading={saving} disabled={!form.statement.trim()}>
          {t('panel.review.save')}
        </Button>
        <Button size="sm" onClick={onCancel}>
          {t('panel.review.cancel')}
        </Button>
      </div>
    </form>
  )
}
