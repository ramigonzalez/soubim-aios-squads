/**
 * Story 13.30: on the Marcos page, the "Hoje" marker stays out of the export, and a capture
 * that fails still shows the error toast with retry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import html2canvas from 'html2canvas'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import ProjectMilestones from '../../pages/ProjectMilestones'
import { usePortuguese } from '../design-system/render'
import { item, PROJECT, TODAY } from './fixtures'

vi.mock('html2canvas', () => ({ default: vi.fn() }))
vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'patch', ReturnType<typeof vi.fn>>
const capture = vi.mocked(html2canvas)

const SOURCE = { id: 's1', title: 'Reunião de coordenação', type: 'meeting' as const, occurred_at: '2026-02-20T10:00:00', visibility: 'shared' as const }
const ITEMS = [
  item({ id: 'm1', statement: 'Fachada ventilada aprovada', is_milestone: true, source: SOURCE, created_at: '2026-02-20T10:00:00' }),
]

function mockApi() {
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/projects/p1') return PROJECT
      if (url.startsWith('/projects/p1/items?')) return { items: ITEMS, total: ITEMS.length, limit: 200, offset: 0, can_manage: true, can_review: true }
      if (url === '/projects/p1/participants') return { participants: [] }
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
  api.post.mockResolvedValue({ data: {} })
}

function renderMarcos() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={['/projects/p1/milestones']}>
            <Routes>
              <Route path="/projects/:id/milestones" element={<ProjectMilestones />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

describe('Story 13.30 — Marcos export', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(TODAY)
    mockApi()
  })
  afterEach(() => vi.useRealTimers())

  it('keeps the "Hoje" marker out of the export', async () => {
    renderMarcos()
    const today = await screen.findByText(/^Hoje · /i)
    expect(today.closest('[data-export-exclude]')).not.toBeNull()
  })

  it('shows the error toast with retry when the capture fails, and retry captures again', async () => {
    capture.mockRejectedValue(new Error('canvas failed'))
    const user = userEvent.setup()
    renderMarcos()
    await screen.findByText('Fachada ventilada aprovada')

    await user.click(await screen.findByRole('button', { name: /Exportar PDF/ }))
    await user.click(await screen.findByRole('menuitem', { name: 'Exportar imagem (JPEG)' }))

    expect(await screen.findByText('Não foi possível exportar a linha do tempo')).toBeInTheDocument()
    expect(capture).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Tentar de novo' }))
    await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2))
  })
})
