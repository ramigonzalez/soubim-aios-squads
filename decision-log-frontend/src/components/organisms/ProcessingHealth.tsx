/**
 * IA e processamento (Stories 13.19 / 13.20), on the platform operator page: the OpenRouter credit
 * left (warning below US$ 5), an alert for failures only the operator can fix (AI credit, key), and
 * the failures of the last two weeks with the real reason code, the raw error and the evidence of a
 * failed extraction. Customers only ever see the plain-language message.
 * Story 13.23: Extrações e custo (duration, model calls, tokens and cost of recent extractions, 7 / 30-day totals).
 * Story 13.27: Armazenamento de gravações (OK / Falhando with the error code), checked on page load.
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, Banner, Button, EmptyState, ErrorState, Icons, SkeletonRows } from '../../design-system'
import { ExtractionCosts } from './ExtractionCosts'
import {
  useLlmCredit,
  useProcessingFailures,
  useStorageHealth,
  type LlmCredit,
  type ProcessingFailure,
  type StorageHealth,
} from '../../hooks/usePlatform'
import { formatDayTime } from '../../lib/format'

const usd = (value: number) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' })

function Credit({ credit }: { credit: LlmCredit }) {
  const { t } = useTranslation('platform')
  if (!credit.available) {
    return <p className="text-small text-ink-2">{t(`health.creditUnavailable.${credit.reason ?? 'unreachable'}`)}</p>
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="flex flex-wrap items-baseline gap-2">
        <span className="font-mono text-h3 text-ink">{usd(credit.remaining_usd ?? 0)}</span>
        {credit.scope && <span className="text-caption text-ink-2">{t(`health.creditScope.${credit.scope}`)}</span>}
      </p>
      {credit.low && <Banner tone="danger">{t('health.creditLow', { threshold: credit.warning_below_usd })}</Banner>}
    </div>
  )
}

const STORAGE_TONES = { ok: 'success', failing: 'danger', not_configured: 'neutral' } as const

/** Story 13.27: recording storage OK / Falhando, the error code, when it was checked, and who fixes it. */
function Storage({ health }: { health: StorageHealth }) {
  const { t } = useTranslation('platform')
  const Icon = health.status === 'ok' ? Icons.check : health.status === 'failing' ? Icons.warning : Icons.info
  return (
    <div className="flex flex-col gap-2">
      <p className="flex flex-wrap items-center gap-2">
        <Badge tone={STORAGE_TONES[health.status]} icon={<Icon aria-hidden />}>
          {t(`health.storageStatus.${health.status}`)}
        </Badge>
        {health.error_code && (
          <Badge tone="danger" mono>
            {health.error_code}
          </Badge>
        )}
        <span className="font-mono text-mono-sm text-ink-2">{t('health.storageChecked', { time: formatDayTime(health.checked_at) })}</span>
      </p>
      {health.status === 'failing' && <Banner tone="danger">{t('health.storageFix')}</Banner>}
      {health.status === 'not_configured' && <p className="text-small text-ink-2">{t('health.storageNotConfigured')}</p>}
    </div>
  )
}

function FailureRow({ failure }: { failure: ProcessingFailure }) {
  const { t } = useTranslation('platform')
  const [open, setOpen] = useState(false)
  const evidence = failure.evidence
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3">
      <p className="flex flex-wrap items-center gap-2">
        <Badge tone={failure.alert ? 'danger' : 'neutral'} mono>
          {failure.reason}
        </Badge>
        <span className="text-small font-semibold text-ink">{failure.organization ?? '—'}</span>
        <span className="font-mono text-mono-sm text-ink-2">{t('health.source', { id: failure.source_id.slice(0, 8) })}</span>
        {failure.attempts != null && <span className="text-caption text-ink-2">{t('health.attempts', { count: failure.attempts })}</span>}
        {failure.failed_at && <span className="ml-auto font-mono text-mono-sm text-ink-2">{formatDayTime(failure.failed_at)}</span>}
      </p>
      {failure.error && <p className="break-words font-mono text-mono-sm text-ink-2">{failure.error}</p>}
      {evidence && (
        <div className="flex flex-col gap-1.5">
          <Button size="sm" variant="link" className="self-start" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {t('health.evidence')}
          </Button>
          {open && (
            <div className="flex flex-col gap-2 rounded-md bg-surface-2 px-3 py-2.5">
              <p className="font-mono text-mono-sm text-ink-2">
                {t('health.tokens', { input: evidence.input_tokens ?? 0, output: evidence.output_tokens ?? 0, stop: evidence.stop_reason ?? '—' })}
              </p>
              {evidence.output_head && (
                <>
                  <span className="text-label uppercase text-ink-2">{t('health.outputHead')}</span>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-mono-sm text-ink">{evidence.output_head}</pre>
                </>
              )}
              {evidence.output_tail && (
                <>
                  <span className="text-label uppercase text-ink-2">{t('health.outputTail')}</span>
                  <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-mono-sm text-ink">{evidence.output_tail}</pre>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

export function ProcessingHealth() {
  const { t } = useTranslation('platform')
  const credit = useLlmCredit()
  const storage = useStorageHealth()
  const failures = useProcessingFailures()
  const list = failures.data ?? []
  const alerts = list.filter((f) => f.alert).length

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-5 md:p-6" aria-labelledby="processing-health">
      <div className="flex flex-col gap-1">
        <h2 id="processing-health" className="text-h3 text-ink">
          {t('health.title')}
        </h2>
        <p className="text-caption text-ink-2">{t('health.subtitle')}</p>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-label uppercase text-ink-2">{t('health.credit')}</h3>
        {credit.isLoading ? (
          <SkeletonRows rows={1} rowClassName="h-row-2" />
        ) : credit.isError || !credit.data ? (
          <p className="text-small text-danger-ink">{t('health.creditError')}</p>
        ) : (
          <Credit credit={credit.data} />
        )}
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-label uppercase text-ink-2">{t('health.storage')}</h3>
        {storage.isLoading ? (
          <SkeletonRows rows={1} rowClassName="h-row-2" />
        ) : storage.isError || !storage.data ? (
          <p className="text-small text-danger-ink">{t('health.storageError')}</p>
        ) : (
          <Storage health={storage.data} />
        )}
      </div>

      <ExtractionCosts />

      {alerts > 0 && <Banner tone="danger">{t('health.alerts', { count: alerts })}</Banner>}

      <div className="flex flex-col gap-2">
        <h3 className="text-label uppercase text-ink-2">{t('health.failuresTitle')}</h3>
        {failures.isLoading ? (
          <SkeletonRows rows={3} rowClassName="h-row-2" />
        ) : failures.isError ? (
          <ErrorState title={t('health.failuresError')} onRetry={() => void failures.refetch()} className="py-6" />
        ) : list.length === 0 ? (
          <EmptyState icon={<Icons.check />} title={t('health.failuresEmpty')} />
        ) : (
          <ul className="flex flex-col divide-y divide-line-soft rounded-lg border border-line">
            {list.map((failure) => (
              <FailureRow key={failure.source_id} failure={failure} />
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
