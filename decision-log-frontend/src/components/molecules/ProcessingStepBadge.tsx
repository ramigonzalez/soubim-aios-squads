/**
 * Story 13.19: the processing step of an approved or failed source in Ingestão —
 * "Na fila", "Processando… 2:15", "Tentando de novo (2/3)", "Falhou". Text + tone, never colour alone.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Badge, Icons, type BadgeTone } from '../../design-system'
import type { ProcessingStep } from '../../lib/sources'

const TONE: Record<ProcessingStep['kind'], BadgeTone> = {
  queued: 'neutral',
  running: 'accent',
  retrying: 'warning',
  failed: 'danger',
}

/** Seconds → "0:42", "2:15", "1:02:03". */
export function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Seconds since `since`, ticking every second (null without a start time). */
export function useElapsed(since: string | null): number | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!since) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [since])
  if (!since) return null
  const start = Date.parse(since)
  return Number.isNaN(start) ? null : Math.max(0, (now - start) / 1000)
}

export function ProcessingStepLabel({ step }: { step: ProcessingStep }) {
  const { t } = useTranslation('inbox')
  const elapsed = useElapsed(step.kind === 'running' ? step.startedAt : null)
  if (step.kind === 'running') return <>{elapsed == null ? t('step.running') : t('step.runningFor', { time: formatElapsed(elapsed) })}</>
  if (step.kind === 'retrying') return <>{t('step.retrying', { attempt: step.attempt, max: step.max })}</>
  return <>{t(`step.${step.kind}`)}</>
}

export function ProcessingStepBadge({ step }: { step: ProcessingStep }) {
  return (
    <Badge tone={TONE[step.kind]} icon={step.kind === 'failed' ? <Icons.warning /> : undefined}>
      <ProcessingStepLabel step={step} />
    </Badge>
  )
}
