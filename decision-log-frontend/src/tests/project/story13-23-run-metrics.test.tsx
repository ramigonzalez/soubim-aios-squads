/**
 * Story 13.23 (pt-BR): the platform page's "Extrações e custo" (7 / 30-day totals, recent extractions
 * with duration, calls, tokens, cost and its source, result) and the meeting's "Versões" list with
 * duration and the real cost.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from 'react-query'
import type { ReactNode } from 'react'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import { ExtractionCosts } from '../../components/organisms/ExtractionCosts'
import ExtractionVersions from '../../components/organisms/ExtractionVersions'
import { formatUsd } from '../../lib/format'
import { usePortuguese } from '../design-system/render'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post', ReturnType<typeof vi.fn>>

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>{ui}</ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

const totals = (over: object) => ({
  extractions: 0, meetings: 0, failed: 0, total_cost_usd: 0, avg_cost_per_meeting_usd: null,
  escalated: 0, escalated_share: null, estimated_runs: 0, unknown_cost_runs: 0, ...over,
})

const metricsRun = (over: object) => ({
  id: 'r1', source_id: 's1', created_at: '2026-12-03T10:00:00Z', meeting_title: 'Quinzenal Edifício Aurora',
  source_type: 'meeting', project: 'Edifício Aurora', organization: 'Atelier Norte', model: 'anthropic/claude-opus-5.5',
  version: 2, status: 'completed', input_tokens: 51000, output_tokens: 23500, started_at: '2026-12-03T10:00:00Z',
  finished_at: '2026-12-03T10:03:05Z', duration_seconds: 185, model_calls: 1, thinking_tokens: 9100, cost_usd: 0.6612,
  cost_source: 'actual', failure_reason: null, ...over,
})

describe('Story 13.23 · Extrações e custo (platform page)', () => {
  usePortuguese()
  beforeEach(() => vi.clearAllMocks())

  function mockMetrics(data: object) {
    api.get.mockImplementation((url: string) => {
      if (url === '/platform/extraction-metrics') return Promise.resolve({ data })
      throw new Error(`unexpected GET ${url}`)
    })
  }

  it('shows the 7-day totals and switches to 30 days', async () => {
    const user = userEvent.setup()
    mockMetrics({
      runs: [metricsRun({})],
      totals: {
        '7d': totals({ extractions: 3, meetings: 2, total_cost_usd: 2.2, avg_cost_per_meeting_usd: 1.1, escalated: 1, escalated_share: 0.3333 }),
        '30d': totals({ extractions: 10, meetings: 8, failed: 1, total_cost_usd: 6.4, avg_cost_per_meeting_usd: 0.8, escalated: 2, escalated_share: 0.2, estimated_runs: 3 }),
      },
    })
    wrap(<ExtractionCosts />)

    const tiles = await screen.findByLabelText('Totais de extração do período')
    expect(within(tiles).getByText('$2.20')).toBeInTheDocument()
    expect(within(tiles).getByText('$1.10')).toBeInTheDocument()
    expect(within(tiles).getByText('33%')).toBeInTheDocument()
    expect(within(tiles).getByText('2 reuniões')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: '30 dias' }))
    const month = screen.getByLabelText('Totais de extração do período')
    expect(within(month).getByText('$6.40')).toBeInTheDocument()
    expect(within(month).getByText('20%')).toBeInTheDocument()
    expect(within(month).getByText('1 falhou')).toBeInTheDocument()
    expect(within(month).getByText('inclui 3 custos estimados')).toBeInTheDocument()
  })

  it('lists recent extractions with duration, calls, tokens, cost source and result', async () => {
    mockMetrics({
      runs: [
        metricsRun({}),
        metricsRun({ id: 'r2', meeting_title: 'Reunião longa', status: 'failed', failure_reason: 'output_cut_off', model_calls: 2,
          cost_usd: 1.2, cost_source: 'estimated', duration_seconds: 420 }),
      ],
      totals: { '7d': totals({}), '30d': totals({}) },
    })
    wrap(<ExtractionCosts />)

    const table = await screen.findByRole('table', { name: /Extrações recentes/ })
    const [, first, second] = within(table).getAllByRole('row')
    expect(within(first).getByText('Quinzenal Edifício Aurora')).toBeInTheDocument()
    expect(within(first).getByText('Edifício Aurora · Atelier Norte')).toBeInTheDocument()
    expect(within(first).getByText('00:03:05')).toBeInTheDocument()
    expect(within(first).getByText('entrada 51000 · saída 23500 · raciocínio 9100')).toBeInTheDocument()
    expect(within(first).getByText('$0.66')).toBeInTheDocument()
    expect(within(first).getByText('real (OpenRouter)')).toBeInTheDocument()
    expect(within(first).getByText('Concluída')).toBeInTheDocument()
    expect(within(second).getByText('2')).toBeInTheDocument()
    expect(within(second).getByText('estimado')).toBeInTheDocument()
    expect(within(second).getByText('output_cut_off')).toBeInTheDocument()
  })

  it('says when there were no extractions', async () => {
    mockMetrics({ runs: [], totals: { '7d': totals({}), '30d': totals({}) } })
    wrap(<ExtractionCosts />)
    expect(await screen.findByText('Nenhuma extração nos últimos 30 dias.')).toBeInTheDocument()
  })

  it('formats US$ amounts', () => {
    expect(formatUsd(0.6612)).toBe('$0.66')
    expect(formatUsd(0.0042)).toBe('$0.0042')
    expect(formatUsd(0)).toBe('$0.00')
  })
})

describe('Story 13.23 · Versões shows duration and the real cost', () => {
  usePortuguese()
  beforeEach(() => vi.clearAllMocks())

  const versionRun = (over: object) => ({
    id: 'v1', version: 1, model: 'anthropic/claude-opus-5.5', prompt_version: 'abc', status: 'completed', is_active: true,
    created_at: '2026-12-03T10:00:00', created_by_name: null, input_tokens: 51000, output_tokens: 23500,
    estimated_cost_usd: 0.674, item_count: 12, counts_by_type: { decision: 12 }, duration_seconds: 185, model_calls: 1,
    cost_usd: 0.6612, cost_source: 'actual', ...over,
  })

  it('lists duration, real cost, the escalation, and a failed run without "Usar esta versão"', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValue({
      data: {
        source_id: 's1', can_manage: true, latest_job: null,
        runs: [
          versionRun({ id: 'v3', version: 3, is_active: false, status: 'failed', failure_reason: 'output_cut_off', model_calls: 2, cost_usd: 1.2, cost_source: 'estimated', item_count: 0 }),
          versionRun({ id: 'v2', version: 2, is_active: false, model_calls: 2, cost_usd: 1.5, cost_source: 'actual' }),
          versionRun({}),
        ],
      },
    })
    wrap(<ExtractionVersions sourceId="s1" />)
    await user.click(await screen.findByRole('button', { name: /Versões \(3\)/ }))

    const [failed, escalated, active] = screen.getAllByRole('listitem')
    expect(within(active).getByText('durou 00:03:05')).toBeInTheDocument()
    expect(within(active).getByText('$0.6612 (real)')).toBeInTheDocument()
    expect(within(escalated).getByText('2 chamadas ao modelo (limite ampliado)')).toBeInTheDocument()
    expect(within(escalated).getByRole('button', { name: 'Usar esta versão' })).toBeInTheDocument()
    expect(within(failed).getByText('Falhou')).toBeInTheDocument()
    expect(within(failed).getByText('$1.2000 (estimado)')).toBeInTheDocument()
    expect(within(failed).queryByRole('button', { name: 'Usar esta versão' })).not.toBeInTheDocument()
  })
})
