/**
 * Stories 13.19 / 13.20 (pt-BR): approved and failed sources stay in Ingestão with their step,
 * failures show a message by who can fix them, retry / Descartar, preview unavailable,
 * processing notifications, and the operator's "IA e processamento" section.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import type { ReactNode } from 'react'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import IngestionInbox from '../../pages/IngestionInbox'
import { NotificationList } from '../../components/organisms/Notifications'
import { ProcessingHealth } from '../../components/organisms/ProcessingHealth'
import { formatElapsed } from '../../components/molecules/ProcessingStepBadge'
import { inboxRefetchInterval } from '../../hooks/useInbox'
import { notificationHref, type AppNotification } from '../../hooks/useNotifications'
import { processingStep } from '../../lib/sources'
import { useAuthStore } from '../../store/authStore'
import { useIngestionStore } from '../../store/ingestionStore'
import type { Source } from '../../types/ingestion'
import { usePortuguese } from '../design-system/render'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'put' | 'patch' | 'delete', ReturnType<typeof vi.fn>>

const GENERIC = 'Não conseguimos processar esta reunião agora. Já fomos avisados. Você pode tentar de novo mais tarde.'
const base = {
  project_id: 'p1', project_name: 'Residential Tower Alpha', source_type: 'meeting', status: 'pending', ai_summary: null, included: true,
  created_at: '2026-12-02T14:05:00', approved_by_name: null, approved_at: null, rejected_by_name: null, rejected_at: null,
  extraction_error: null, extracted_item_count: 0, can_review: true, can_manage: true, candidates_ready: true, candidates: [],
  call_id: '', meeting_date: '2026-12-02T14:00:00', meeting_type: '', source_label: 'Fathom', transcript_url: null,
}
const job = (over: object) => ({ status: 'queued', attempts: 0, max_attempts: 3, run_after: null, started_at: null, last_error: null, ...over })
const QUEUED = { ...base, id: 'q1', title: 'Reunião na fila', status: 'approved', job: job({}) }
const RUNNING = { ...base, id: 'r1', title: 'Reunião processando', status: 'approved', job: job({ status: 'running', attempts: 1, started_at: new Date(Date.now() - 135_000).toISOString() }) }
const RETRYING = { ...base, id: 't1', title: 'Reunião com nova tentativa', status: 'approved', job: job({ attempts: 1 }) }
const FAILED = { ...base, id: 'f1', title: 'Reunião com falha', status: 'failed', failure: 'generic', job: job({ status: 'failed', attempts: 1 }) }
const CUT = { ...base, id: 'f2', title: 'Reunião longa', status: 'failed', failure: 'output_cut_off' }
const FATHOM = { ...base, id: 'f3', title: 'Reunião do Fathom', status: 'failed', failure: 'fathom_disconnected' }
const NO_PREVIEW = { ...base, id: 'n1', title: 'Sem prévia', candidates_ready: false, candidates_unavailable: true, candidates: null }

function mockApi(sources: object[], history: object[] = []) {
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/ingestion') return { sources, total: sources.length, pending_count: sources.filter((s) => (s as Source).status === 'pending').length }
      if (url === '/ingestion/history') return { sources: history, total: history.length }
      if (url === '/integrations/fathom/unassigned') return []
      if (url === '/projects') return { projects: [{ id: 'p1', name: 'Residential Tower Alpha', access_level: 'admin' }], total: 1, limit: 100, offset: 0 }
      if (url === '/organizations/me') return []
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
  api.post.mockResolvedValue({ data: { id: 'f1', ingestion_status: 'approved' } })
  api.patch.mockResolvedValue({ data: {} })
}

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={['/ingestion']}>{ui}</MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

async function openRow(user: ReturnType<typeof userEvent.setup>, title: string) {
  await user.click(await screen.findByRole('option', { name: new RegExp(title) }))
  return screen.getByRole('complementary', { name: title })
}

describe('Story 13.19 · Ingestão keeps approved and failed sources', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.releasePointerCapture = () => undefined
    Element.prototype.scrollIntoView = () => undefined
    useIngestionStore.setState({ activeTab: 'pending', filters: { project_id: null, source_type: null, date_from: null, date_to: null } })
  })

  it('shows each row step: Na fila, Processando… with the elapsed time, Tentando de novo (n/3), Falhou', async () => {
    mockApi([QUEUED, RUNNING, RETRYING, FAILED])
    wrap(<IngestionInbox />)
    expect(within(await screen.findByRole('option', { name: /Reunião na fila/ })).getByText('Na fila')).toBeInTheDocument()
    expect(within(screen.getByRole('option', { name: /Reunião processando/ })).getByText(/^Processando… 2:1\d$/)).toBeInTheDocument()
    expect(within(screen.getByRole('option', { name: /nova tentativa/ })).getByText('Tentando de novo (2/3)')).toBeInTheDocument()
    expect(within(screen.getByRole('option', { name: /Reunião com falha/ })).getByText('Falhou')).toBeInTheDocument()
    // nothing here is pending: the header counts only pending rows, no row can be bulk-selected
    expect(screen.getByText('nenhum pendente')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Selecionar todos' })).toBeDisabled()
  })

  it('a running row explains it is processing and offers no approve / reject', async () => {
    const user = userEvent.setup()
    mockApi([RUNNING])
    wrap(<IngestionInbox />)
    const panel = await openRow(user, 'Reunião processando')
    expect(within(panel).getByText(/Uma reunião longa leva de 3 a 8 minutos/)).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: /Aprovar/ })).not.toBeInTheDocument()
    expect(within(panel).queryByText('A IA está preparando a prévia dos itens…')).not.toBeInTheDocument()
  })

  it('a failed row shows the generic message, retries and discards from the panel', async () => {
    const user = userEvent.setup()
    mockApi([FAILED])
    wrap(<IngestionInbox />)
    const panel = await openRow(user, 'Reunião com falha')
    expect(within(panel).getByRole('alert')).toHaveTextContent(`A extração falhou. ${GENERIC}`)
    expect(within(panel).queryByText(/Código para a operação/)).not.toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'Tentar de novo' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/ingestion/f1/retry'))
    expect(await screen.findByText('Extração reiniciada')).toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'Descartar' }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/ingestion/f1', { ingestion_status: 'rejected' }))
  })

  it('the keyboard does not approve or reject a failed row', async () => {
    const user = userEvent.setup()
    mockApi([FAILED])
    wrap(<IngestionInbox />)
    await openRow(user, 'Reunião com falha')
    await user.keyboard('a')
    await user.keyboard('r')
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('customer-fixable failures say what happened; Fathom offers to reconnect', async () => {
    const user = userEvent.setup()
    mockApi([CUT, FATHOM])
    wrap(<IngestionInbox />)
    const cut = await openRow(user, 'Reunião longa')
    expect(within(cut).getByText('A reunião é longa demais para processar de uma vez.')).toBeInTheDocument()
    const fathom = await openRow(user, 'Reunião do Fathom')
    expect(within(fathom).getByText('A conexão com o Fathom expirou.')).toBeInTheDocument()
    expect(within(fathom).getByRole('link', { name: 'Reconectar Fathom' })).toHaveAttribute('href', '/settings/integrations')
  })

  it('platform operators also see the reason code', async () => {
    const user = userEvent.setup()
    mockApi([{ ...FAILED, failure_reason: 'ai_credits_exhausted' }])
    wrap(<IngestionInbox />)
    const panel = await openRow(user, 'Reunião com falha')
    expect(within(panel).getByText('Código para a operação: ai_credits_exhausted')).toBeInTheDocument()
  })

  it('a preview that failed or timed out says so, and approving still works', async () => {
    const user = userEvent.setup()
    mockApi([NO_PREVIEW])
    wrap(<IngestionInbox />)
    const panel = await openRow(user, 'Sem prévia')
    expect(within(panel).getByText(/^Prévia indisponível/)).toBeInTheDocument()
    expect(within(panel).queryByText('A IA está preparando a prévia dos itens…')).not.toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: /Aprovar/ }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/ingestion/n1', { ingestion_status: 'approved' }))
  })

  it('Histórico shows the customer message next to Falhou', async () => {
    const user = userEvent.setup()
    mockApi([], [{ ...CUT, approved_by_name: 'Gabriela', approved_at: '2026-12-02T10:00:00' }])
    wrap(<IngestionInbox />)
    await user.click(await screen.findByRole('tab', { name: /Histórico/ }))
    expect(await screen.findByText('A reunião é longa demais para processar de uma vez.')).toBeInTheDocument()
    expect(screen.getByText('Falhou')).toBeInTheDocument()
  })
})

describe('Story 13.19 · helpers', () => {
  it('derives the processing step from status and job', () => {
    expect(processingStep({ ...base, status: 'pending' } as unknown as Source)).toBeNull()
    expect(processingStep(QUEUED as unknown as Source)).toEqual({ kind: 'queued' })
    expect(processingStep(RETRYING as unknown as Source)).toEqual({ kind: 'retrying', attempt: 2, max: 3 })
    expect(processingStep(RUNNING as unknown as Source)).toMatchObject({ kind: 'running' })
    expect(processingStep(FAILED as unknown as Source)).toEqual({ kind: 'failed' })
    expect(processingStep({ ...base, status: 'approved', job: null } as unknown as Source)).toEqual({ kind: 'queued' })
  })

  it('refreshes every 5 s while something is in progress, else every 30 s', () => {
    expect(inboxRefetchInterval([QUEUED] as unknown as Source[])).toBe(5_000)
    expect(inboxRefetchInterval([{ ...base, candidates_ready: false }] as unknown as Source[])).toBe(5_000)
    expect(inboxRefetchInterval([NO_PREVIEW] as unknown as Source[])).toBe(30_000)
    expect(inboxRefetchInterval([FAILED] as unknown as Source[])).toBe(30_000)
    expect(inboxRefetchInterval(undefined)).toBe(30_000)
  })

  it('formats the elapsed time', () => {
    expect(formatElapsed(42)).toBe('0:42')
    expect(formatElapsed(135)).toBe('2:15')
    expect(formatElapsed(3723)).toBe('1:02:03')
  })
})

describe('Story 13.19 · notifications', () => {
  usePortuguese()
  const today = new Date().toISOString()
  const project = { id: 'p1', name: 'Residential Tower Alpha' }
  const LIST: AppNotification[] = [
    { key: 'processed:j1', kind: 'processed', at: today, read: false, count: 7, project, source: { id: 's1', type: 'meeting', title: 'Coordenação MEP' } },
    { key: 'failed:j2', kind: 'processing_failed', at: today, read: false, failure: 'generic', project, source: { id: 's2', type: 'meeting', title: 'Revisão estrutural' } },
    { key: 'failed:j3', kind: 'processing_failed', at: today, read: false, failure: 'output_cut_off', project, source: { id: 's3', type: 'meeting', title: 'Reunião longa' } },
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    useAuthStore.setState({ isAuthenticated: true })
    api.get.mockResolvedValue({ data: { notifications: LIST, unread: 3 } })
  })

  it('tells the approver the result, with the customer message on failure', async () => {
    wrap(<NotificationList />)
    expect(await screen.findByText('Reunião processada: 7 itens')).toBeInTheDocument()
    expect(screen.getByText(`Falha ao processar: ${GENERIC}`)).toBeInTheDocument()
    expect(screen.getByText('Falha ao processar: A reunião é longa demais para processar de uma vez.')).toBeInTheDocument()
  })

  it('a failure leads to the row in Ingestão, a result to the meeting', () => {
    expect(notificationHref(LIST[0])).toBe('/projects/p1/meetings/s1')
    expect(notificationHref(LIST[1])).toBe('/ingestion?project=p1&focus=s2')
  })
})

const EMPTY_TOTALS = {
  extractions: 0, meetings: 0, failed: 0, total_cost_usd: 0, avg_cost_per_meeting_usd: null,
  escalated: 0, escalated_share: null, estimated_runs: 0, unknown_cost_runs: 0,
}

describe('Story 13.20 · IA e processamento (platform page)', () => {
  usePortuguese()
  beforeEach(() => vi.clearAllMocks())

  function mockPlatform(credit: object, failures: object[]) {
    api.get.mockImplementation((url: string) => {
      if (url === '/platform/llm-credits') return Promise.resolve({ data: credit })
      if (url === '/platform/processing-failures') return Promise.resolve({ data: { failures } })
      if (url === '/platform/extraction-metrics') return Promise.resolve({ data: { runs: [], totals: { '7d': EMPTY_TOTALS, '30d': EMPTY_TOTALS } } })  // Story 13.23
      if (url === '/platform/storage-health') return Promise.resolve({ data: { status: 'ok', error_code: null, checked_at: '2026-12-04T14:00:00Z' } })  // Story 13.27
      throw new Error(`unexpected GET ${url}`)
    })
  }

  it('warns below US$ 5 and lists failures with the real reason and the evidence', async () => {
    const user = userEvent.setup()
    mockPlatform(
      { provider: 'openrouter', available: true, scope: 'account', remaining_usd: 1.51, warning_below_usd: 5, low: true, reason: null },
      [
        { source_id: 'd3e557bf-0000', organization: 'Atelier Norte', source_type: 'meeting', failed_at: '2026-12-02T14:00:00Z', reason: 'output_cut_off', alert: false, error: 'cut off at 64000', attempts: 1,
          evidence: { input_tokens: 60784, output_tokens: 64000, stop_reason: 'max_tokens', output_head: '{"items": [', output_tail: '"decision"},' } },
        { source_id: '8757ae21-0000', organization: 'Atelier Norte', source_type: 'meeting', failed_at: '2026-12-02T15:00:00Z', reason: 'ai_credits_exhausted', alert: true, error: 'Error code: 402', attempts: 1, evidence: null },
      ],
    )
    wrap(<ProcessingHealth />)
    expect(await screen.findByText('$1.51')).toBeInTheDocument()
    expect(screen.getByText(/Crédito abaixo de US\$ 5/)).toBeInTheDocument()
    expect(await screen.findByText('1 falha precisa da operação (crédito ou chave da IA).')).toBeInTheDocument()
    expect(screen.getByText('ai_credits_exhausted')).toBeInTheDocument()
    expect(screen.getByText('Fonte d3e557bf')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Evidência da extração' }))
    expect(screen.getByText('Entrada 60784 · saída 64000 tokens · parada: max_tokens')).toBeInTheDocument()
    expect(screen.getByText('{"items": [')).toBeInTheDocument()
  })

  it('explains when the credit cannot be shown', async () => {
    mockPlatform({ provider: 'openrouter', available: false, scope: 'key', remaining_usd: null, warning_below_usd: 5, low: false, reason: 'no_limit' }, [])
    wrap(<ProcessingHealth />)
    expect(await screen.findByText(/defina OPENROUTER_MANAGEMENT_KEY/)).toBeInTheDocument()
    expect(await screen.findByText('Nenhuma falha nas últimas 2 semanas.')).toBeInTheDocument()
  })
})
