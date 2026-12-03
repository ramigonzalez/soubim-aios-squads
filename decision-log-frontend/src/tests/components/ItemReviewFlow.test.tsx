/**
 * Story 13.24 review flow (without checks): the fields that matter per type with the rest under
 * "Mais detalhes", auto-advance to the next pending item of the same source, and the
 * C / E / D / J / K keys in the item panel.
 */
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { QueryClient, QueryClientProvider, useQuery } from 'react-query'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import { ItemDetailPanel, type ItemDetailPanelProps } from '../../components/organisms/ItemDetailPanel'
import { ProjectItemPanel } from '../../components/organisms/ProjectItemPanel'
import { useItemPanel } from '../../hooks/useItemPanel'
import type { ProjectItem } from '../../types/projectItem'
import { usePortuguese } from '../design-system/render'
import { item } from '../project/fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'patch', ReturnType<typeof vi.fn>>

const S1 = { id: 's1', title: 'Revisão do projeto estrutural', type: 'meeting' as const, occurred_at: '2026-02-06T10:00:00' }
const S2 = { id: 's2', title: 'Compatibilização', type: 'meeting' as const, occurred_at: '2026-02-07T10:00:00' }

function wrap(ui: ReactNode, initialEntries = ['/projects/p1/history']) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={initialEntries}>{ui}</MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  )
}

function renderPanel(target: ProjectItem, overrides: Partial<ItemDetailPanelProps> = {}) {
  const props: ItemDetailPanelProps = {
    projectId: 'p1', open: true, item: target, stages: [], canManage: true, canReview: true,
    hasPrevious: true, hasNext: true, onPrevious: vi.fn(), onNext: vi.fn(), onClose: vi.fn(),
    onOpenItem: vi.fn(), onToggleMilestone: vi.fn(), onToggleDone: vi.fn(), ...overrides,
  }
  render(wrap(<ItemDetailPanel {...props} />))
  return props
}

/** the panel's visible title (Radix also renders an sr-only h2 with the same text) */
const H2 = { selector: 'h2.text-h2' }
const reviewBlock = () => screen.getByRole('heading', { name: 'Revisão' }).closest('section')!
const moreDetails = () => within(reviewBlock()).getByRole('button', { name: 'Mais detalhes' })
/** Put focus inside the panel, as a reviewer working in it would have. */
const focusPanel = () => act(() => screen.getByRole('button', { name: 'Fechar (Esc)' }).focus())

const DECISION = item({
  id: 'dec', item_type: 'decision', source: S1, review_status: 'pending',
  title: 'Concreto C50 nos pilares', statement: 'Usar concreto C50 nos pilares do térreo',
  who: 'Carlos', why: 'Reduz a seção dos pilares', causation: 'Pedido do cliente por vãos livres',
  consensus: { structural: { status: 'AGREE' }, architecture: { status: 'MIXED', notes: 'Ver acabamento' } },
  impacts: { cost_impact: '+R$ 40 mil', risk_level: 'high' },
})
const ACTION = item({
  id: 'act', item_type: 'action_item', source: S1, review_status: 'pending',
  statement: 'Enviar memorial de cálculo', who: 'Ana', owner: 'Bruno', due_date: '2026-03-10', why: 'O cliente pediu',
})
const TOPIC = item({
  id: 'top', item_type: 'topic', source: S1, review_status: 'pending',
  statement: 'Prazo da prefeitura para o alvará', who: 'Lucia', why: 'Afeta o cronograma',
})

describe('Story 13.24 · review flow', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    api.get.mockResolvedValue({ data: [] })
    api.post.mockImplementation((_url: string, body: object) => Promise.resolve({ data: { ...body } }))
    api.patch.mockResolvedValue({ data: {} })
  })

  describe('fields that matter per type', () => {
    it('a decision shows who decided, why, consensus and impact; the rest is under "Mais detalhes"', async () => {
      const user = userEvent.setup()
      renderPanel(DECISION)
      const block = reviewBlock()
      expect(screen.getByText('Concreto C50 nos pilares', H2)).toBeInTheDocument()
      expect(screen.getByText('Usar concreto C50 nos pilares do térreo')).toBeInTheDocument()
      expect(within(block).getByText('Quem decidiu')).toBeInTheDocument()
      expect(within(block).getByText('Carlos')).toBeInTheDocument()
      expect(within(block).getByText('Reduz a seção dos pilares')).toBeInTheDocument()
      expect(within(block).getByText('Consenso')).toBeInTheDocument()
      expect(within(block).getByText('Impactos')).toBeInTheDocument()
      expect(within(block).getByText('+R$ 40 mil')).toBeInTheDocument()
      // causation is not a decision field: collapsed, but reachable
      expect(screen.queryByText('Pedido do cliente por vãos livres')).not.toBeInTheDocument()
      expect(moreDetails()).toHaveAttribute('aria-expanded', 'false')
      await user.click(moreDetails())
      expect(within(block).getByText('Pedido do cliente por vãos livres')).toBeInTheDocument()
      expect(within(block).getByRole('button', { name: 'Menos detalhes' })).toHaveAttribute('aria-expanded', 'true')
    })

    it('fields are not repeated: no "Visão geral" tab and no "Quem" row while reviewing', () => {
      renderPanel(DECISION)
      expect(screen.queryByRole('tab', { name: 'Visão geral' })).not.toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'Trecho da fonte' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getAllByText('Carlos')).toHaveLength(1)
      expect(screen.getAllByText('Reduz a seção dos pilares')).toHaveLength(1)
    })

    it('an action shows owner and due date; who and why are under "Mais detalhes"', async () => {
      const user = userEvent.setup()
      renderPanel(ACTION)
      const block = reviewBlock()
      expect(screen.getByText('Enviar memorial de cálculo', H2)).toBeInTheDocument()
      expect(within(block).getByText('Responsável')).toBeInTheDocument()
      expect(within(block).getByText('Bruno')).toBeInTheDocument()
      expect(within(block).getByText('Prazo')).toBeInTheDocument()
      expect(screen.queryByText('Ana')).not.toBeInTheDocument()
      expect(screen.queryByText('O cliente pediu')).not.toBeInTheDocument()
      await user.click(moreDetails())
      expect(within(block).getByText('Quem')).toBeInTheDocument()
      expect(within(block).getByText('Ana')).toBeInTheDocument()
      expect(within(block).getByText('O cliente pediu')).toBeInTheDocument()
    })

    it('a topic shows only its statement; everything else is under "Mais detalhes"', async () => {
      const user = userEvent.setup()
      renderPanel(TOPIC)
      const block = reviewBlock()
      expect(screen.getByText('Prazo da prefeitura para o alvará', H2)).toBeInTheDocument()
      expect(within(block).queryByRole('term')).not.toBeInTheDocument()
      expect(screen.queryByText('Lucia')).not.toBeInTheDocument()
      await user.click(moreDetails())
      expect(within(block).getByText('Lucia')).toBeInTheDocument()
      expect(within(block).getByText('Afeta o cronograma')).toBeInTheDocument()
    })

    it('no "Mais detalhes" when the item has nothing else', () => {
      renderPanel(item({ id: 'bare', item_type: 'idea', source: S1, review_status: 'pending', who: '', statement: 'Fachada verde' }))
      expect(within(reviewBlock()).queryByRole('button', { name: 'Mais detalhes' })).not.toBeInTheDocument()
    })

    it('confirmed items and non-reviewers keep the full detail layout', () => {
      renderPanel({ ...DECISION, review_status: 'approved', reviewed_by: 'u1', reviewed_by_name: 'Ana' })
      expect(screen.getByRole('tab', { name: 'Visão geral' })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByText('Pedido do cliente por vãos livres')).toBeInTheDocument()
      expect(within(reviewBlock()).queryByRole('button', { name: 'Mais detalhes' })).not.toBeInTheDocument()
    })

    it('the edit form shows the type fields; title (and why outside decisions) under "Mais detalhes", still saved', async () => {
      const user = userEvent.setup()
      renderPanel(ACTION)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Editar' }))
      const form = reviewBlock().querySelector('form')!
      expect(within(form).getByLabelText('Descrição')).toHaveValue('Enviar memorial de cálculo')
      expect(within(form).getByLabelText('Responsável')).toHaveValue('Bruno')
      expect(within(form).getByLabelText('Prazo')).toHaveValue('2026-03-10')
      expect(within(form).queryByLabelText('Título')).not.toBeInTheDocument()
      expect(within(form).queryByLabelText('Por quê')).not.toBeInTheDocument()
      await user.click(within(form).getByRole('button', { name: 'Mais detalhes' }))
      expect(within(form).getByLabelText('Título')).toBeInTheDocument()
      expect(within(form).getByLabelText('Por quê')).toHaveValue('O cliente pediu')
      await user.click(within(form).getByRole('button', { name: 'Salvar alterações' }))
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledWith('/projects/p1/items/act/review', {
          title: null, statement: 'Enviar memorial de cálculo', why: 'O cliente pediu', owner: 'Bruno', due_date: '2026-03-10',
        }),
      )
    })

    it('a decision edits its why without opening "Mais detalhes"', async () => {
      const user = userEvent.setup()
      renderPanel(DECISION)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Editar' }))
      const form = reviewBlock().querySelector('form')!
      expect(within(form).getByLabelText('Por quê')).toHaveValue('Reduz a seção dos pilares')
      expect(within(form).queryByLabelText('Título')).not.toBeInTheDocument()
    })
  })

  describe('keyboard', () => {
    it('C confirms and D discards a pending item', async () => {
      const user = userEvent.setup()
      renderPanel(DECISION)
      focusPanel()
      await user.keyboard('c')
      await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/dec/review', { status: 'approved' }))
      await user.keyboard('D')
      await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/dec/review', { status: 'rejected' }))
    })

    it('E opens the edit form with the statement focused, without typing the "e"', async () => {
      const user = userEvent.setup()
      renderPanel(DECISION)
      focusPanel()
      await user.keyboard('e')
      const statement = within(reviewBlock().querySelector('form')!).getByLabelText('Descrição')
      expect(statement).toHaveFocus()
      expect(statement).toHaveValue('Usar concreto C50 nos pilares do térreo')
    })

    it('keys are ignored while typing', async () => {
      const user = userEvent.setup()
      const props = renderPanel(DECISION)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Editar' }))
      const statement = within(reviewBlock().querySelector('form')!).getByLabelText('Descrição')
      await user.clear(statement)
      await user.type(statement, 'cdejk')
      expect(statement).toHaveValue('cdejk')
      expect(api.post).not.toHaveBeenCalled()
      expect(props.onNext).not.toHaveBeenCalled()
      expect(props.onPrevious).not.toHaveBeenCalled()
    })

    it('C / E / D do nothing for someone who cannot review', async () => {
      const user = userEvent.setup()
      renderPanel(DECISION, { canReview: false })
      focusPanel()
      await user.keyboard('ced')
      expect(api.post).not.toHaveBeenCalled()
      expect(document.querySelector('form')).toBeNull()
    })

    it('C does nothing on a confirmed item (no Confirmar button), D still discards', async () => {
      const user = userEvent.setup()
      renderPanel({ ...DECISION, review_status: 'approved', reviewed_by: 'u1' })
      focusPanel()
      await user.keyboard('c')
      expect(api.post).not.toHaveBeenCalled()
      await user.keyboard('d')
      await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/dec/review', { status: 'rejected' }))
    })

    it('J goes to the next item and K to the previous one, for everyone', async () => {
      const user = userEvent.setup()
      const props = renderPanel(DECISION, { canReview: false })
      focusPanel()
      await user.keyboard('j')
      expect(props.onNext).toHaveBeenCalledTimes(1)
      await user.keyboard('K')
      expect(props.onPrevious).toHaveBeenCalledTimes(1)
    })

    it('shows the keys next to the review choices and in the arrows\' labels', () => {
      renderPanel(DECISION)
      const block = reviewBlock()
      expect(within(block).getByRole('button', { name: 'Confirmar' })).toHaveAttribute('aria-keyshortcuts', 'C')
      expect(within(block).getByRole('button', { name: 'Confirmar' }).querySelector('kbd')).toHaveTextContent('C')
      expect(within(block).getByRole('button', { name: 'Editar' }).querySelector('kbd')).toHaveTextContent('E')
      expect(within(block).getByRole('button', { name: 'Descartar' }).querySelector('kbd')).toHaveTextContent('D')
      expect(screen.getByRole('button', { name: 'Próximo item (↓ ou J)' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Item anterior (↑ ou K)' })).toBeInTheDocument()
    })
  })

  describe('auto-advance (panel wired to the URL)', () => {
    let server: ProjectItem[]

    function Page() {
      const query = useQuery(['projectItems', 'p1'], () => Promise.resolve(server.map((i) => ({ ...i }))))
      const items = query.data ?? []
      const panel = useItemPanel(items.map((i) => i.id))
      const location = useLocation()
      const navigate = useNavigate()
      return (
        <>
          <output data-testid="search">{location.search}</output>
          {items.map((i) => (
            <button key={i.id} type="button" onClick={() => panel.open(i.id)}>
              {`abrir ${i.id}`}
            </button>
          ))}
          <button type="button" onClick={() => navigate(-1)}>
            voltar do navegador
          </button>
          <ProjectItemPanel projectId="p1" items={items} panel={panel} stages={[]} canManage canReview listReady={!!query.data} />
        </>
      )
    }

    const search = () => screen.getByTestId('search').textContent
    const setStatus = (id: string, status: ProjectItem['review_status']) => {
      server = server.map((i) => (i.id === id ? { ...i, review_status: status, reviewed_by: 'u1' } : i))
    }

    beforeEach(() => {
      server = [
        item({ id: 'a', source: S1, review_status: 'pending', statement: 'Item A' }),
        item({ id: 'b', source: S1, review_status: 'approved', statement: 'Item B' }),
        item({ id: 'c', source: S2, review_status: 'pending', statement: 'Item C' }),
        item({ id: 'd', source: S1, review_status: 'pending', statement: 'Item D' }),
      ]
      api.post.mockImplementation((url: string, body: { status: ProjectItem['review_status'] }) => {
        const id = url.split('/')[4]
        setStatus(id, body.status)
        return Promise.resolve({ data: server.find((i) => i.id === id) })
      })
      api.patch.mockImplementation((url: string) => {
        const id = url.split('/')[4]
        setStatus(id, 'approved')
        return Promise.resolve({ data: server.find((i) => i.id === id) })
      })
    })

    async function openA(user: ReturnType<typeof userEvent.setup>) {
      render(wrap(<Page />))
      await user.click(await screen.findByRole('button', { name: 'abrir a' }))
      expect(await screen.findByText('Item A', H2)).toBeInTheDocument()
    }

    it('Confirmar opens the next pending item of the same meeting (skips reviewed items and other meetings)', async () => {
      const user = userEvent.setup()
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Confirmar' }))
      expect(await screen.findByText('Item D', H2)).toBeInTheDocument()
      expect(search()).toBe('?item=d')
    })

    it('Descartar opens the next pending item too', async () => {
      const user = userEvent.setup()
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Descartar' }))
      expect(await screen.findByText('Item D', H2)).toBeInTheDocument()
    })

    it('saving an edit opens the next pending item', async () => {
      const user = userEvent.setup()
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Editar' }))
      await user.click(screen.getByRole('button', { name: 'Salvar alterações' }))
      expect(await screen.findByText('Item D', H2)).toBeInTheDocument()
      expect(api.patch).toHaveBeenCalledWith('/projects/p1/items/a/review', expect.objectContaining({ statement: 'Item A' }))
    })

    it('with the keyboard: C, then D on the next one, then "all reviewed"', async () => {
      const user = userEvent.setup()
      await openA(user)
      focusPanel()
      await user.keyboard('c')
      expect(await screen.findByText('Item D', H2)).toBeInTheDocument()
      // the list has refetched: A is confirmed now
      await waitFor(() => expect(server.find((i) => i.id === 'a')?.review_status).toBe('approved'))
      await user.keyboard('d')
      expect(await screen.findByText('Todos os itens desta reunião foram revisados')).toBeInTheDocument()
      expect(search()).toBe('?item=d')
      expect(screen.getByText('Item D', H2)).toBeInTheDocument()
    })

    it('the last pending item stays open with "Todos os itens desta reunião foram revisados"', async () => {
      const user = userEvent.setup()
      server = server.map((i) => (i.id === 'd' ? { ...i, review_status: 'approved' } : i))
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Confirmar' }))
      expect(await within(reviewBlock()).findByRole('status')).toHaveTextContent('Todos os itens desta reunião foram revisados')
      expect(search()).toBe('?item=a')
      // the message belongs to that item: moving away drops it
      await user.click(screen.getByRole('button', { name: 'abrir b' }))
      expect(await screen.findByText('Item B', H2)).toBeInTheDocument()
      expect(screen.queryByText('Todos os itens desta reunião foram revisados')).not.toBeInTheDocument()
    })

    it('"Voltar para pendente" does not advance', async () => {
      const user = userEvent.setup()
      setStatus('a', 'approved')
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Voltar para pendente' }))
      await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/a/review', { status: 'pending' }))
      expect(search()).toBe('?item=a')
    })

    it('browser Back still closes the panel after an auto-advance (the advance replaces the URL)', async () => {
      const user = userEvent.setup()
      await openA(user)
      await user.click(within(reviewBlock()).getByRole('button', { name: 'Confirmar' }))
      expect(await screen.findByText('Item D', H2)).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'voltar do navegador' }))
      await waitFor(() => expect(search()).toBe(''))
      expect(screen.queryByText('Item D', H2)).not.toBeInTheDocument()
    })
  })
})

describe('Story 13.24 · review flow (en)', () => {
  it('uses the English labels', async () => {
    const user = userEvent.setup()
    renderPanel(ACTION, { allReviewed: true })
    const block = screen.getByRole('heading', { name: 'Review' }).closest('section')!
    expect(within(block).getByText('Owner')).toBeInTheDocument()
    expect(within(block).getByRole('status')).toHaveTextContent('All items from this meeting have been reviewed')
    await user.click(within(block).getByRole('button', { name: 'More details' }))
    expect(within(block).getByRole('button', { name: 'Fewer details' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next item (↓ or J)' })).toBeInTheDocument()
  })
})
