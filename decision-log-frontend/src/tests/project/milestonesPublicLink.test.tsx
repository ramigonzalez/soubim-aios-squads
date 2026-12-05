/**
 * Story 13.29: the Marcos page marks milestones that stay out of the public link, and the
 * share dialog counts only the ones the client sees.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import ProjectMilestones from '../../pages/ProjectMilestones'
import { ShareMilestonesDialog } from '../../components/organisms/ShareMilestonesDialog'
import { usePortuguese } from '../design-system/render'
import { item, PROJECT, TODAY } from './fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'patch', ReturnType<typeof vi.fn>>

const SHARED = { id: 's1', title: 'Reunião de coordenação', type: 'meeting' as const, occurred_at: '2026-02-20T10:00:00', visibility: 'shared' as const }
const INTERNAL = { id: 's2', title: 'Reunião interna da equipe', type: 'meeting' as const, occurred_at: '2026-02-21T10:00:00', visibility: 'internal' as const }

const ITEMS = [
  item({ id: 'pub', statement: 'Fachada ventilada aprovada', is_milestone: true, source: SHARED, created_at: '2026-02-20T10:00:00' }),
  item({ id: 'int', statement: 'Laje nervurada no térreo', is_milestone: true, source: INTERNAL, created_at: '2026-02-21T10:00:00' }),
  item({ id: 'pen', statement: 'Paleta de cores do hall', is_milestone: true, source: SHARED, review_status: 'pending', created_at: '2026-02-22T10:00:00' }),
  item({ id: 'man', statement: 'Entrega do anteprojeto', is_milestone: true, source: null, occurred_at: '2026-02-23T10:00:00', created_at: '2026-02-23T10:00:00' }),
  item({ id: 'other', statement: 'Revisar memorial', source: INTERNAL }),
]

function mockApi(items = ITEMS) {
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/projects/p1') return PROJECT
      if (url.startsWith('/projects/p1/items?')) return { items, total: items.length, limit: 200, offset: 0, can_manage: true, can_review: true }
      if (url === '/projects/p1/milestones/share') return { links: [] }
      if (url === '/projects/p1/participants') return { participants: [] }
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
  api.post.mockResolvedValue({ data: {} })
}

function wrap(ui: JSX.Element, path = '/projects/p1/milestones') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/projects/:id/milestones" element={ui} />
              <Route path="*" element={ui} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

const rowOf = (title: string) => screen.getByText(title).closest('button')!

describe('Story 13.29 — milestones out of the public link', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(TODAY)
    mockApi()
  })
  afterEach(() => vi.useRealTimers())

  describe('Marcos', () => {
    it('marks only the milestones that stay out of the link, with the reason', async () => {
      wrap(<ProjectMilestones />)
      await screen.findByText('Fachada ventilada aprovada')

      expect(within(rowOf('Fachada ventilada aprovada')).queryByText('Fora do link')).not.toBeInTheDocument()
      expect(within(rowOf('Laje nervurada no térreo')).getByText('Fora do link')).toBeInTheDocument()
      expect(within(rowOf('Paleta de cores do hall')).getByText('Fora do link')).toBeInTheDocument()
      expect(within(rowOf('Entrega do anteprojeto')).getByText('Fora do link')).toBeInTheDocument()

      expect(rowOf('Laje nervurada no térreo')).toHaveTextContent('Reunião interna. Para aparecer no link, um admin da organização marca a reunião como compartilhada.')
      expect(rowOf('Paleta de cores do hall')).toHaveTextContent('Aguardando confirmação. Aparece no link depois de confirmado.')
      expect(rowOf('Entrega do anteprojeto')).toHaveTextContent('Item sem reunião. Itens criados à mão não aparecem no link.')
    })

    it('shows the reason in a tooltip on hover and keeps the marker out of the PDF export', async () => {
      const user = userEvent.setup()
      wrap(<ProjectMilestones />)
      await screen.findByText('Laje nervurada no térreo')
      const marker = within(rowOf('Laje nervurada no térreo')).getByText('Fora do link')
      expect(marker.closest('[data-export-exclude]')).not.toBeNull()
      await user.hover(marker)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Reunião interna.')
    })

    it('keeps the milestone count and layout unchanged', async () => {
      wrap(<ProjectMilestones />)
      expect(await screen.findByText(/4 marcos · 3 etapas/)).toBeInTheDocument()
    })
  })

  describe('Compartilhar marcos', () => {
    it('counts only the milestones in the link and says why the rest stay out', async () => {
      wrap(<ShareMilestonesDialog projectId="p1" open onOpenChange={() => undefined} />, '/')
      expect(await screen.findByText('3 marcos ficam fora do link: 1 de reunião interna, 1 aguardando confirmação, 1 sem reunião.')).toBeInTheDocument()
      expect(screen.getByText(/^1 marco · /)).toBeInTheDocument()
    })

    it('shows no summary line when every milestone is in the link', async () => {
      mockApi([ITEMS[0], item({ is_milestone: true, source: SHARED })])
      wrap(<ShareMilestonesDialog projectId="p1" open onOpenChange={() => undefined} />, '/')
      expect(await screen.findByText(/^2 marcos · /)).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByText(/fora do link/)).not.toBeInTheDocument())
    })
  })
})
