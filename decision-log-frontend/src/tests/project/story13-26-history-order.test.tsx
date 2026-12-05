/**
 * Story 13.26: the Histórico band's "Confirmar N" confirms exactly the N pending items it shows
 * (after filters), and the items of a meeting keep their meeting order (timestamp), whatever the
 * API order and whatever gets starred.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import ProjectHistory from '../../pages/ProjectHistory'
import type { ProjectItem } from '../../types/projectItem'
import { usePortuguese } from '../design-system/render'
import { item, PROJECT, TODAY } from './fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'patch', ReturnType<typeof vi.fn>>

const MEETING = { id: 'm1', title: 'Reunião de coordenação', type: 'meeting' as const, occurred_at: '2026-02-06T10:00:00' }
const at = (id: string, statement: string, timestamp: string | undefined, extra: Partial<ProjectItem> = {}) =>
  item({ id, statement, timestamp, source: MEETING, created_at: '2026-02-06T11:00:00', ...extra })

// API order is deliberately not the meeting order
const ITEMS = [
  at('t4', 'Sem horário B', undefined, { created_at: '2026-02-06T11:00:01' }),
  at('t2', 'Fachada ventilada', '0:12:05', { review_status: 'pending', affected_disciplines: ['architecture'] }),
  at('t5', 'Sem horário A', ''),
  at('t1', 'Abertura da reunião', '00:01:10', { review_status: 'pending', affected_disciplines: ['structural'] }),
  at('t3', 'Reservatório na cobertura', '01:02:00', { review_status: 'pending', affected_disciplines: ['architecture'] }),
]
const MEETING_ORDER = ['t1', 't2', 't3', 't5', 't4']

let listed: ProjectItem[] = ITEMS

function mockApi() {
  listed = ITEMS
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/projects/p1') return PROJECT
      if (url.startsWith('/projects/p1/items?')) return { items: listed, total: listed.length, limit: 200, offset: 0 }
      if (url === '/projects/p1/participants') return { participants: [] }
      if (url === '/projects/p1/milestones/share') return { links: [] }
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
  api.post.mockImplementation((_url: string, body: { item_ids?: string[] }) => Promise.resolve({ data: { updated: body.item_ids?.length ?? 0 } }))
  api.patch.mockImplementation((url: string, body: object) => {
    const id = url.split('/').pop()
    return Promise.resolve({ data: { ...ITEMS.find((i) => i.id === id), ...body } })
  })
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/projects/:id/history" element={<ProjectHistory />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

const rowIds = () => Array.from(document.querySelectorAll<HTMLElement>('[data-item-id]')).map((el) => el.dataset.itemId)

describe('Story 13.26 — Histórico', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(TODAY)
    mockApi()
  })
  afterEach(() => vi.useRealTimers())

  describe('Confirmar N pendentes', () => {
    it('with a filter active, sends only the visible pending ids and toasts that count', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/history?disc=architecture')
      await user.click(await screen.findByRole('button', { name: 'Confirmar 2 pendentes' }))
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith('/projects/p1/items/review', { status: 'approved', source_id: undefined, item_ids: ['t2', 't3'] }),
      )
      expect(await screen.findByText('2 itens confirmados')).toBeInTheDocument()
    })

    it('without a filter, sends every pending id of the band', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/history')
      await user.click(await screen.findByRole('button', { name: 'Confirmar 3 pendentes' }))
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith('/projects/p1/items/review', { status: 'approved', source_id: undefined, item_ids: ['t1', 't2', 't3'] }),
      )
      expect(await screen.findByText('3 itens confirmados')).toBeInTheDocument()
    })
  })

  describe('order inside a meeting', () => {
    it('sorts the band by timestamp, earliest first; items without one last, by created_at then id', async () => {
      renderAt('/projects/p1/history')
      await screen.findAllByText('5 itens')
      expect(rowIds()).toEqual(MEETING_ORDER)
    })

    it('keeps the order after starring an item, even when the API returns it elsewhere', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/history')
      await screen.findAllByText('5 itens')
      expect(rowIds()).toEqual(MEETING_ORDER)

      // after the update the API returns the starred row in another position (unstable ties)
      listed = [...ITEMS.filter((i) => i.id !== 't2'), { ...ITEMS[1], is_milestone: true }]
      const calls = api.get.mock.calls.length
      const row = document.querySelector<HTMLElement>('[data-item-id="t2"]') as HTMLElement
      await user.click(within(row).getByRole('button', { name: 'Marcar como marco' }))
      await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/projects/p1/items/t2', { is_milestone: true }))
      await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(calls))
      await waitFor(() =>
        expect(within(document.querySelector<HTMLElement>('[data-item-id="t2"]') as HTMLElement).getByRole('button', { name: 'Remover dos marcos' })).toBeInTheDocument(),
      )
      expect(rowIds()).toEqual(MEETING_ORDER)
    })
  })
})
