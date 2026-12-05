/**
 * Story 13.27 (pt-BR): when recording storage fails, the meeting viewer keeps the player area with a
 * calm notice (no external link), the transcript and items stay, and "Ouvir trecho" is disabled.
 * The operator's "IA e processamento" section shows "Armazenamento de gravações": OK or Falhando.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import type { ReactNode } from 'react'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import ProjectMeetingViewer from '../../pages/ProjectMeetingViewer'
import { ProcessingHealth } from '../../components/organisms/ProcessingHealth'
import { usePortuguese } from '../design-system/render'
import { item, PROJECT } from '../project/fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), defaults: {} } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'put' | 'patch', ReturnType<typeof vi.fn>>

const NOTICE = 'Gravação indisponível no momento. Tente de novo em alguns minutos.'
const TRANSCRIPT = '0:05 - Gabriela\n  Vamos começar.\n5:30 - Carlos\n  Proponho C50 nos pilares.'
const SOURCE = { id: 's1', title: 'Revisão do projeto estrutural', type: 'meeting' as const, occurred_at: '2026-02-06T10:00:00' }
const ITEMS = [item({ id: 'c50', statement: 'Concreto C50 nos pilares', timestamp: '5:32', source: SOURCE })]
const EMPTY_TOTALS = {
  extractions: 0, meetings: 0, failed: 0, total_cost_usd: 0, avg_cost_per_meeting_usd: null,
  escalated: 0, escalated_share: null, estimated_runs: 0, unknown_cost_runs: 0,
}

let meeting: Record<string, unknown>
let storageHealth: Record<string, unknown>

function mockApi() {
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/projects/p1') return PROJECT
      if (url === '/projects/p1/participants') return { participants: [] }
      if (url === '/sources/s1/meeting') return meeting
      if (url.startsWith('/projects/p1/items?')) return { items: ITEMS, total: ITEMS.length, limit: 200, offset: 0 }
      if (url.startsWith('/sources/s1/extraction-runs')) return { runs: [], latest_job: null }
      if (url.endsWith('/similar')) return { items: [] }
      if (url === '/platform/llm-credits') return { provider: 'openrouter', available: false, scope: null, remaining_usd: null, warning_below_usd: 5, low: false, reason: 'no_limit' }
      if (url === '/platform/processing-failures') return { failures: [] }
      if (url === '/platform/extraction-metrics') return { runs: [], totals: { '7d': EMPTY_TOTALS, '30d': EMPTY_TOTALS } }
      if (url === '/platform/storage-health') return storageHealth
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
}

function wrap(ui: ReactNode, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/projects/:id/meetings/:sourceId" element={ui} />
              <Route path="/" element={ui} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

describe('Story 13.27 · meeting viewer, recording unavailable', () => {
  usePortuguese()

  beforeEach(() => {
    vi.clearAllMocks()
    Element.prototype.scrollTo = vi.fn()
    meeting = {
      id: 's1', project_id: 'p1', title: 'Revisão do projeto estrutural', source_type: 'meeting', occurred_at: '2026-02-06T10:00:00',
      duration_minutes: 45, summary: 'Resumo.', transcript: TRANSCRIPT, recording: { type: 'unavailable' }, visibility: 'internal',
    }
    mockApi()
  })

  it('keeps the player area with the notice, the transcript and the items, and no external link', async () => {
    wrap(<ProjectMeetingViewer />, '/projects/p1/meetings/s1')
    const notice = await screen.findByTestId('recording-unavailable')
    expect(notice).toHaveTextContent(NOTICE)
    expect(notice).toHaveClass('aspect-video')
    expect(screen.queryByTestId('meeting-video')).not.toBeInTheDocument()
    expect(screen.queryByText(/Abrir gravação/)).not.toBeInTheDocument()
    expect(screen.getByTestId('transcript-list')).toHaveTextContent('Proponho C50 nos pilares.')
    const aside = (await screen.findByRole('heading', { name: /Itens extraídos/ })).closest('aside')!
    expect(await within(aside).findByRole('button', { name: /Concreto C50 nos pilares/ })).toBeInTheDocument()
  })

  it('disables "ouvir trecho" in the item panel', async () => {
    const user = userEvent.setup()
    wrap(<ProjectMeetingViewer />, '/projects/p1/meetings/s1')
    const aside = (await screen.findByRole('heading', { name: /Itens extraídos/ })).closest('aside')!
    await user.click((await within(aside).findAllByRole('button', { name: 'Detalhe' }))[0])
    const panel = screen.getByRole('dialog')
    const listen = within(panel).getByText('ouvir trecho').closest('[aria-disabled]')
    expect(listen).toHaveAttribute('aria-disabled', 'true')
    expect(within(panel).queryByRole('link', { name: /ouvir trecho/ })).not.toBeInTheDocument()
  })

  it('without a stored recording, the external link is unchanged', async () => {
    meeting = { ...meeting, recording: { type: 'external', url: 'https://fathom.example/share/abc' } }
    wrap(<ProjectMeetingViewer />, '/projects/p1/meetings/s1')
    expect(await screen.findByRole('link', { name: /Abrir gravação/ })).toHaveAttribute('href', 'https://fathom.example/share/abc')
    expect(screen.queryByTestId('recording-unavailable')).not.toBeInTheDocument()
  })
})

describe('Story 13.27 · Armazenamento de gravações (platform page)', () => {
  usePortuguese()

  beforeEach(() => {
    vi.clearAllMocks()
    mockApi()
  })

  it('shows OK with when it was checked', async () => {
    storageHealth = { status: 'ok', error_code: null, checked_at: '2026-12-04T14:05:00' }
    wrap(<ProcessingHealth />)
    expect(screen.getByRole('heading', { name: 'Armazenamento de gravações' })).toBeInTheDocument()
    expect(await screen.findByText('OK')).toBeInTheDocument()
    expect(screen.getByText(/^verificado 04\/12/)).toBeInTheDocument()
    expect(screen.queryByText(/Quem resolve/)).not.toBeInTheDocument()
  })

  it('shows Falhando with the error code and who fixes it', async () => {
    storageHealth = { status: 'failing', error_code: 'SignatureDoesNotMatch', checked_at: '2026-12-04T14:05:00' }
    wrap(<ProcessingHealth />)
    expect(await screen.findByText('Falhando')).toBeInTheDocument()
    expect(screen.getByText('SignatureDoesNotMatch')).toBeInTheDocument()
    expect(screen.getByText(/Quem resolve: a operação\. .*provedor de armazenamento .*variáveis compartilhadas S3_\* no Railway/)).toBeInTheDocument()
  })
})
