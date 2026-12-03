/**
 * Ingestão inbox data (README §5.7): pending sources with the decision-panel
 * data, the history, and decisions that happen immediately with "Desfazer"
 * (README §8.2, backend undo window G5).
 * Story 13.19: the list also keeps approved sources until they are processed and
 * failed ones (`ingestion_status=inbox`), so nothing seems to disappear.
 */
import { useQuery, useQueryClient } from 'react-query'
import { useTranslation } from 'react-i18next'
import api from '../services/api'
import { ingestionService } from '../services/ingestionService'
import { useToast } from '../design-system'
import type { IngestionHistoryResponse, IngestionResponse, Source } from '../types/ingestion'

export const INBOX_PENDING_KEY = ['inbox', 'pending']
export const INBOX_HISTORY_KEY = ['inbox', 'history']

/** Refresh every 5 s while a row is being processed or its AI preview is on the way. */
export function inboxRefetchInterval(sources: Source[] | undefined): number {
  const busy = (sources ?? []).some(
    (s) => s.status === 'approved' || (s.status === 'pending' && !s.candidates_ready && !s.candidates_unavailable),
  )
  return busy ? 5_000 : 30_000
}

export function useInboxPending() {
  return useQuery<IngestionResponse, Error>(
    INBOX_PENDING_KEY,
    async () => (await api.get<IngestionResponse>('/ingestion', { params: { ingestion_status: 'inbox', limit: 200 } })).data,
    {
      staleTime: 15_000,
      refetchInterval: (data) => inboxRefetchInterval(data?.sources),
    },
  )
}

export function useInboxHistory(enabled: boolean) {
  return useQuery<IngestionHistoryResponse, Error>(
    INBOX_HISTORY_KEY,
    async () => (await api.get<IngestionHistoryResponse>('/ingestion/history', { params: { limit: 200 } })).data,
    {
      enabled,
      staleTime: 15_000,
      refetchInterval: (data) => (data?.sources.some((s) => s.status === 'approved') ? 5_000 : false),
    },
  )
}

/** Approve / reject now, offer "Desfazer" (back to pending while the extraction hasn't started). */
export function useInboxDecision() {
  const { t } = useTranslation('inbox')
  const toast = useToast()
  const queryClient = useQueryClient()

  const refresh = () => {
    void queryClient.invalidateQueries('inbox')
    void queryClient.invalidateQueries('ingestion')
    void queryClient.invalidateQueries('ingestion-pending-count')
    void queryClient.invalidateQueries('projects')
    void queryClient.invalidateQueries('projectItems')
  }

  // approved rows stay as "Na fila" until processed (13.19); rejected ones leave the list
  const applyLocally = (ids: string[], action: 'approve' | 'reject') =>
    queryClient.setQueryData<IngestionResponse | undefined>(INBOX_PENDING_KEY, (old) => {
      if (!old) return old
      const wasPending = old.sources.filter((s) => ids.includes(s.id) && s.status === 'pending').length
      const sources =
        action === 'reject'
          ? old.sources.filter((s) => !ids.includes(s.id))
          : old.sources.map((s) =>
              ids.includes(s.id)
                ? { ...s, status: 'approved' as const, failure: null, job: { status: 'queued' as const, attempts: 0, max_attempts: s.job?.max_attempts ?? 3, run_after: null, last_error: null } }
                : s,
            )
      return { ...old, sources, pending_count: Math.max(0, old.pending_count - wasPending) }
    })

  const decide = async (ids: string[], action: 'approve' | 'reject', projectId?: string) => {
    if (!ids.length) return
    await queryClient.cancelQueries(INBOX_PENDING_KEY)
    applyLocally(ids, action)
    const many = ids.length > 1
    try {
      if (many) await ingestionService.batchAction({ source_ids: ids, action })
      else if (action === 'approve') await ingestionService.approveSource(ids[0], projectId)
      else await ingestionService.rejectSource(ids[0])
    } catch {
      toast.show({ message: t('toast.error'), tone: 'error' })
      refresh()
      return
    }
    // the toast waits for the decision to be saved, so "Desfazer" always has something to undo
    toast.show({
      message:
        action === 'approve'
          ? many
            ? t('toast.approvedMany', { count: ids.length })
            : t('toast.approved')
          : many
            ? t('toast.rejectedMany', { count: ids.length })
            : t('toast.rejected'),
      tone: action === 'approve' ? 'success' : 'neutral',
      onUndo: () => {
        void ingestionService
          .undo(ids)
          .then(() => toast.show({ message: t('toast.undone'), tone: 'neutral' }))
          .catch(() => toast.show({ message: t('toast.error'), tone: 'error' }))
          .finally(refresh)
      },
    })
    refresh()
  }

  return { decide, refresh }
}
