/**
 * Extrações e custo (Story 13.23), inside "IA e processamento" on the platform operator page:
 * totals for the last 7 / 30 days (extractions, total cost, average cost per meeting, share that
 * needed the second call with the higher cap) and the recent extractions with duration, model calls,
 * tokens, cost and its source (real from the provider, or estimated) and the result.
 * Meeting title and project / organization only: never transcript text (the API does not send it).
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, EmptyState, ErrorState, Icons, KpiTile, KpiTiles, SegmentedControl, SkeletonRows } from '../../design-system'
import { useExtractionMetrics, type ExtractionTotals, type PlatformExtractionRun } from '../../hooks/usePlatform'
import { formatClock, formatDayTime, formatUsd } from '../../lib/format'

type Period = '7d' | '30d'

const number = (value: number | null | undefined) => (value == null ? '—' : String(value))

function Totals({ totals }: { totals: ExtractionTotals }) {
  const { t } = useTranslation('platform')
  const share = totals.escalated_share == null ? '—' : `${Math.round(totals.escalated_share * 100)}%`
  const estimated = totals.estimated_runs + totals.unknown_cost_runs
  return (
    <KpiTiles label={t('costs.totalsLabel')}>
      <KpiTile
        label={t('costs.extractions')}
        value={totals.extractions}
        note={totals.failed > 0 ? t('costs.failedNote', { count: totals.failed }) : t('costs.meetingsNote', { count: totals.meetings })}
        tone={totals.failed > 0 ? 'warning' : 'neutral'}
      />
      <KpiTile
        label={t('costs.total')}
        value={formatUsd(totals.total_cost_usd)}
        note={estimated > 0 ? t('costs.estimatedNote', { count: estimated }) : undefined}
      />
      <KpiTile label={t('costs.average')} value={totals.avg_cost_per_meeting_usd == null ? '—' : formatUsd(totals.avg_cost_per_meeting_usd)} />
      <KpiTile label={t('costs.escalated')} value={share} note={t('costs.escalatedNote', { count: totals.escalated })} />
    </KpiTiles>
  )
}

function Cost({ run }: { run: PlatformExtractionRun }) {
  const { t } = useTranslation('platform')
  if (run.cost_usd == null) return <span className="text-caption text-ink-2">{t('costs.costUnknown')}</span>
  return (
    <span className="flex flex-col">
      <span className="font-mono text-mono text-ink">{formatUsd(run.cost_usd)}</span>
      <span className="text-caption text-ink-2">{t(`costs.source.${run.cost_source ?? 'estimated'}`)}</span>
    </span>
  )
}

function RunRow({ run }: { run: PlatformExtractionRun }) {
  const { t } = useTranslation('platform')
  const failed = run.status === 'failed'
  return (
    <tr className="border-b border-line-soft align-top last:border-b-0">
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-mono-sm text-ink-2">{run.created_at ? formatDayTime(run.created_at) : '—'}</td>
      <td className="min-w-48 px-3 py-2.5">
        <span className="block text-small font-semibold text-ink">{run.meeting_title || t('costs.untitled')}</span>
        <span className="block text-caption text-ink-2">{[run.project, run.organization].filter(Boolean).join(' · ') || '—'}</span>
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-mono-sm text-ink-2">{run.model ?? '—'}</td>
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-mono-sm text-ink">
        {run.duration_seconds == null ? '—' : formatClock(run.duration_seconds)}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-mono-sm text-ink">{run.model_calls ?? '—'}</td>
      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-mono-sm text-ink-2">
        {t('costs.tokens', { input: number(run.input_tokens), output: number(run.output_tokens), thinking: number(run.thinking_tokens) })}
      </td>
      <td className="whitespace-nowrap px-3 py-2.5">
        <Cost run={run} />
      </td>
      <td className="whitespace-nowrap px-3 py-2.5">
        {failed ? (
          <Badge tone="danger" mono>
            {run.failure_reason ?? t('costs.failed')}
          </Badge>
        ) : (
          <Badge tone="success">{t('costs.completed')}</Badge>
        )}
      </td>
    </tr>
  )
}

export function ExtractionCosts() {
  const { t } = useTranslation('platform')
  const metrics = useExtractionMetrics()
  const [period, setPeriod] = useState<Period>('7d')
  const runs = metrics.data?.runs ?? []
  const totals = metrics.data?.totals?.[period]

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-label uppercase text-ink-2">{t('costs.title')}</h3>
        <SegmentedControl<Period>
          label={t('costs.windowLabel')}
          value={period}
          onValueChange={setPeriod}
          options={[
            { value: '7d', label: t('costs.window7') },
            { value: '30d', label: t('costs.window30') },
          ]}
        />
      </div>
      {metrics.isLoading ? (
        <SkeletonRows rows={3} rowClassName="h-row-2" />
      ) : metrics.isError || !totals ? (
        <ErrorState title={t('costs.error')} onRetry={() => void metrics.refetch()} className="py-6" />
      ) : (
        <>
          <Totals totals={totals} />
          {runs.length === 0 ? (
            <EmptyState icon={<Icons.history />} title={t('costs.empty')} />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left">
                <caption className="sr-only">{t('costs.tableCaption')}</caption>
                <thead className="border-b border-line bg-surface-2">
                  <tr>
                    {(['date', 'meeting', 'model', 'duration', 'calls', 'tokensHeader', 'cost', 'result'] as const).map((column) => (
                      <th key={column} scope="col" className="whitespace-nowrap px-3 py-2 text-label uppercase text-ink-2">
                        {t(`costs.columns.${column}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => (
                    <RunRow key={run.id} run={run} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-caption text-ink-2">{t('costs.note')}</p>
        </>
      )}
    </div>
  )
}
