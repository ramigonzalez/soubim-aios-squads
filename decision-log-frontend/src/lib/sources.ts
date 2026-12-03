/** Human title and date of an ingestion source (meeting · e-mail · document). */
import type { Source } from '../types/ingestion'

export function sourceTitle(source: Source): string {
  if (source.source_type === 'meeting') return source.title
  if (source.source_type === 'email') return source.subject
  return source.file_name
}

/** Story 13.19: where an approved or failed source is in its processing; null for other statuses. */
export type ProcessingStep =
  | { kind: 'queued' }
  | { kind: 'running'; startedAt: string | null }
  | { kind: 'retrying'; attempt: number; max: number }
  | { kind: 'failed' }

export function processingStep(source: Source): ProcessingStep | null {
  if (source.status === 'failed') return { kind: 'failed' }
  if (source.status !== 'approved') return null
  const job = source.job
  if (job?.status === 'running') return { kind: 'running', startedAt: job.started_at ?? null }
  // a failed attempt waiting for its backoff: the next one is attempts + 1
  if (job && job.attempts > 0) return { kind: 'retrying', attempt: job.attempts + 1, max: job.max_attempts }
  return { kind: 'queued' }
}

export function sourceDate(source: Source): string {
  if (source.source_type === 'meeting') return source.meeting_date || source.created_at
  if (source.source_type === 'email') return source.email_date || source.created_at
  return source.upload_date || source.created_at
}
