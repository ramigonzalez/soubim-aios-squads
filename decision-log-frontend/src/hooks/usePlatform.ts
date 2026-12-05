/**
 * React Query hooks for the platform operator page (Story 12.13): organizations (counts only),
 * their status, and new-company invitations. Every call is checked on the backend (403 for anyone
 * but the platform operator).
 */
import { useMutation, useQuery, useQueryClient } from 'react-query'
import api from '../services/api'
import type {
  OrganizationInvitationInfo,
  OrganizationStatus,
  PlatformOrganization,
  PlatformOrganizationDetail,
} from '../types/organization'

const ORGANIZATIONS_KEY = 'platformOrganizations'
const organizationKey = (id: string) => ['platformOrganization', id]
const INVITATIONS_KEY = 'platformInvitations'

export function usePlatformOrganizations() {
  return useQuery<PlatformOrganization[], Error>(
    ORGANIZATIONS_KEY,
    async () =>
      (await api.get<{ organizations: PlatformOrganization[] }>('/platform/organizations')).data.organizations,
    { retry: false }
  )
}

export function usePlatformOrganization(id: string | null) {
  return useQuery<PlatformOrganizationDetail, Error>(
    organizationKey(id ?? ''),
    async () => (await api.get<PlatformOrganizationDetail>(`/platform/organizations/${id}`)).data,
    { enabled: !!id, retry: false }
  )
}

export function useSetOrganizationStatus() {
  const queryClient = useQueryClient()
  return useMutation<PlatformOrganization, Error, { id: string; status: OrganizationStatus }>(
    async ({ id, status }) => (await api.patch<PlatformOrganization>(`/platform/organizations/${id}`, { status })).data,
    {
      onSuccess: (_data, { id }) => {
        queryClient.invalidateQueries(ORGANIZATIONS_KEY)
        queryClient.invalidateQueries(organizationKey(id))
      },
    }
  )
}

export function useCompanyInvitations() {
  return useQuery<OrganizationInvitationInfo[], Error>(
    INVITATIONS_KEY,
    async () =>
      (await api.get<{ invitations: OrganizationInvitationInfo[] }>('/platform/invitations')).data.invitations,
    { retry: false }
  )
}

/** First owner of a company that has no organization yet; the response carries the invite link once. */
export function useCreateCompanyInvitation() {
  const queryClient = useQueryClient()
  return useMutation<OrganizationInvitationInfo, Error, { email: string; organizationName: string }>(
    async ({ email, organizationName }) =>
      (
        await api.post<OrganizationInvitationInfo>('/platform/invitations', {
          email,
          organization_name: organizationName,
        })
      ).data,
    { onSuccess: () => queryClient.invalidateQueries(INVITATIONS_KEY) }
  )
}

export function useRevokeCompanyInvitation() {
  const queryClient = useQueryClient()
  return useMutation<unknown, Error, string>(id => api.delete(`/platform/invitations/${id}`), {
    onSuccess: () => queryClient.invalidateQueries(INVITATIONS_KEY),
  })
}

// ─── Stories 13.19 / 13.20: AI credit and processing failures ───────────────

export interface LlmCredit {
  provider: string
  available: boolean
  scope: 'account' | 'key' | null
  remaining_usd: number | null
  warning_below_usd: number
  low: boolean
  reason: 'not_openrouter' | 'no_limit' | 'unauthorized' | 'unreachable' | null
}

export interface ProcessingFailure {
  source_id: string
  organization: string | null
  source_type: string
  failed_at: string | null
  /** Internal reason code (app/services/failure_reasons.py) */
  reason: string
  /** A platform problem the operator must fix (AI credit or key) */
  alert: boolean
  error: string | null
  attempts: number | null
  /** Token usage and head / tail of the model output of a failed extraction (13.20) */
  evidence: {
    input_tokens?: number
    output_tokens?: number
    stop_reason?: string | null
    output_head?: string
    output_tail?: string
  } | null
}

export function useLlmCredit() {
  return useQuery<LlmCredit, Error>('platformLlmCredit', async () => (await api.get<LlmCredit>('/platform/llm-credits')).data, {
    retry: false,
    staleTime: 60_000,
  })
}

export function useProcessingFailures() {
  return useQuery<ProcessingFailure[], Error>(
    'platformProcessingFailures',
    async () => (await api.get<{ failures: ProcessingFailure[] }>('/platform/processing-failures')).data.failures,
    { retry: false, staleTime: 30_000 }
  )
}

// ─── Story 13.27: recording storage health ──────────────────────────────────

export interface StorageHealth {
  status: 'ok' | 'failing' | 'not_configured'
  /** Provider error code (e.g. SignatureDoesNotMatch) when failing; never a key or the provider message */
  error_code: string | null
  checked_at: string
}

/** One cheap list-objects call on the backend each time the page loads (no background job). */
export function useStorageHealth() {
  return useQuery<StorageHealth, Error>(
    'platformStorageHealth',
    async () => (await api.get<StorageHealth>('/platform/storage-health')).data,
    { retry: false, staleTime: 0, refetchOnWindowFocus: false }
  )
}

// ─── Story 13.23: extraction run metrics ────────────────────────────────────

export type CostSource = 'actual' | 'estimated'

/** Duration, calls and cost of an extraction run (Versões list and the platform page). */
export interface RunMetrics {
  started_at?: string | null
  finished_at?: string | null
  duration_seconds?: number | null
  /** 1, or 2 when a cut-off answer was retried at the higher cap */
  model_calls?: number | null
  /** Output tokens minus the estimated JSON tokens */
  thinking_tokens?: number | null
  /** Real cost from the provider when available, else the MODEL_PRICING estimate */
  cost_usd?: number | null
  cost_source?: CostSource | null
  failure_reason?: string | null
}

export interface PlatformExtractionRun extends RunMetrics {
  id: string
  source_id: string
  created_at: string | null
  meeting_title: string | null
  source_type: string | null
  project: string | null
  organization: string | null
  model: string | null
  version: number
  status: string
  input_tokens: number | null
  output_tokens: number | null
}

export interface ExtractionTotals {
  extractions: number
  meetings: number
  failed: number
  total_cost_usd: number
  avg_cost_per_meeting_usd: number | null
  escalated: number
  /** 0–1: share of extractions that needed the second call */
  escalated_share: number | null
  estimated_runs: number
  unknown_cost_runs: number
}

export interface ExtractionMetricsResponse {
  runs: PlatformExtractionRun[]
  totals: { '7d': ExtractionTotals; '30d': ExtractionTotals }
}

export function useExtractionMetrics() {
  return useQuery<ExtractionMetricsResponse, Error>(
    'platformExtractionMetrics',
    async () => (await api.get<ExtractionMetricsResponse>('/platform/extraction-metrics')).data,
    { retry: false, staleTime: 30_000 }
  )
}
