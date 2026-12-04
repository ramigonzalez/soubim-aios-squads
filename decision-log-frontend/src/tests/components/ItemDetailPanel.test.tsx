/**
 * Story 13.22: item review as three equal choices (Confirmar · Editar · Descartar),
 * the status labels, and the info tooltips on review and Similares (pt-BR).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import { ItemDetailPanel } from '../../components/organisms/ItemDetailPanel'
import type { ProjectItem } from '../../types/projectItem'
import { usePortuguese } from '../design-system/render'
import { item } from '../project/fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'patch', ReturnType<typeof vi.fn>>

const REVIEW_INFO =
  'A IA extraiu este item da reunião. Confirme se está certo, edite o que precisar ou descarte. Só itens confirmados ficam visíveis para todos do projeto.'
const SIMILAR_INFO = 'Outros itens da mesma reunião ou da mesma disciplina, para ver se o assunto já apareceu antes.'

function renderPanel(target: ProjectItem, canReview = true) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter>
            <ItemDetailPanel
              projectId="p1" open item={target} stages={[]} canManage canReview={canReview}
              hasPrevious={false} hasNext={false} onPrevious={vi.fn()} onNext={vi.fn()} onClose={vi.fn()}
              onOpenItem={vi.fn()} onToggleMilestone={vi.fn()} onToggleDone={vi.fn()}
            />
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

const reviewBlock = (label = 'Revisão') => screen.getByRole('heading', { name: label }).closest('section')!
// the label without the keyboard hint (Story 13.24 adds C / E / D <kbd> hints)
const label = (b: HTMLElement) =>
  b.getAttribute('aria-label') ?? [...b.childNodes].filter((n) => n.nodeName !== 'KBD').map((n) => n.textContent).join('')
const buttonNames = (el: HTMLElement) => within(el).getAllByRole('button').map(label)

/** Tab through the panel until `target` has focus: proves it is reachable by keyboard. */
async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 40 && document.activeElement !== target; i += 1) await user.tab()
  expect(target).toHaveFocus()
}

describe('Story 13.22 · item review', () => {
  usePortuguese()
  beforeEach(() => {
    vi.clearAllMocks()
    api.get.mockResolvedValue({ data: { items: [] } })
    api.post.mockImplementation((_url: string, body: object) => Promise.resolve({ data: { ...body } }))
    api.patch.mockResolvedValue({ data: {} })
  })

  it('offers a pending item three choices in order: Confirmar (primary), Editar and Descartar (same weight)', () => {
    renderPanel(item({ id: 'p', statement: 'Concreto C50', review_status: 'pending' }))
    const block = reviewBlock()
    expect(within(block).getByText('Aguardando revisão')).toBeInTheDocument()
    expect(buttonNames(block)).toEqual(['Como funciona a revisão', 'Confirmar', 'Editar', 'Descartar'])
    const confirm = within(block).getByRole('button', { name: 'Confirmar' })
    const edit = within(block).getByRole('button', { name: 'Editar' })
    const discard = within(block).getByRole('button', { name: 'Descartar' })
    expect(confirm).toHaveClass('bg-ink')
    expect(edit.className).toBe(discard.className)
    expect(edit).toHaveClass('border-line-strong', 'h-8', 'flex-1')
    expect(confirm).toHaveClass('h-8', 'flex-1')
    expect(within(block).queryByRole('button', { name: 'Voltar para pendente' })).not.toBeInTheDocument()
  })

  it('confirms and discards through the review endpoint', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', review_status: 'pending' }))
    await user.click(within(reviewBlock()).getByRole('button', { name: 'Confirmar' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/p/review', { status: 'approved' }))
    await user.click(within(reviewBlock()).getByRole('button', { name: 'Descartar' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/projects/p1/items/p/review', { status: 'rejected' }))
  })

  it('Editar opens the form, and saving sends the edit (which confirms the item)', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', statement: 'Concreto C50', review_status: 'pending' }))
    await user.click(within(reviewBlock()).getByRole('button', { name: 'Editar' }))
    await user.click(screen.getByRole('button', { name: 'Salvar alterações' }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/projects/p1/items/p/review', expect.objectContaining({ statement: 'Concreto C50' })))
  })

  it('a confirmed item shows "Confirmado" and a ghost "Voltar para pendente"', () => {
    renderPanel(item({ id: 'a', review_status: 'approved', reviewed_by: 'u1', reviewed_by_name: 'Ana' }))
    const block = reviewBlock()
    expect(within(block).getByText('Confirmado')).toBeInTheDocument()
    expect(within(block).getByText('Confirmado por Ana')).toBeInTheDocument()
    expect(buttonNames(block)).toEqual(['Como funciona a revisão', 'Editar', 'Descartar', 'Voltar para pendente'])
    expect(within(block).getByRole('button', { name: 'Voltar para pendente' })).toHaveClass('bg-transparent')
  })

  it('an edited, confirmed item reads "Confirmado (editado)"', () => {
    renderPanel(item({ id: 'e', review_status: 'approved', is_edited: true, reviewed_by: 'u1', reviewed_by_name: 'Ana', original: { statement: 'Concreto C40' } }))
    const block = reviewBlock()
    expect(within(block).getByText('Confirmado (editado)')).toBeInTheDocument()
    expect(within(block).queryByText('Editado')).not.toBeInTheDocument()
  })

  it('a discarded item reads "Descartado" and can be confirmed or sent back to pending', () => {
    renderPanel(item({ id: 'r', review_status: 'rejected', reviewed_by: 'u1', reviewed_by_name: 'Ana' }))
    const block = reviewBlock()
    expect(within(block).getByText('Descartado')).toBeInTheDocument()
    expect(buttonNames(block)).toEqual(['Como funciona a revisão', 'Confirmar', 'Editar', 'Voltar para pendente'])
  })

  it('an approved item nobody reviewed (manual, older) keeps only the Editar shortcut', () => {
    renderPanel(item({ id: 'm', review_status: 'approved' }))
    expect(screen.queryByRole('heading', { name: 'Revisão' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Editar' })).toBeInTheDocument()
  })

  it('explains review in a tooltip reachable by keyboard focus', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', review_status: 'pending' }))
    await tabTo(user, within(reviewBlock()).getByRole('button', { name: 'Como funciona a revisão' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(REVIEW_INFO)
  })

  it('explains Similares in a tooltip instead of the old intro text', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', review_status: 'pending' }))
    await user.click(screen.getByRole('tab', { name: /Similares/ }))
    expect(screen.queryByText(/Itens da mesma disciplina ou da mesma fonte/)).not.toBeInTheDocument()
    await tabTo(user, screen.getByRole('button', { name: 'Como os similares são escolhidos' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(SIMILAR_INFO)
  })

  it('opens an info tooltip on tap too (no hover on touch screens)', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', review_status: 'pending' }))
    await user.click(within(reviewBlock()).getByRole('button', { name: 'Como funciona a revisão' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(REVIEW_INFO)
  })

  it('explains the item type with the rule the AI uses (Story 13.25)', async () => {
    const user = userEvent.setup()
    renderPanel(item({ id: 'p', item_type: 'decision', review_status: 'pending' }))
    await user.click(screen.getByRole('button', { name: 'O que define este tipo' }))
    const tip = await screen.findByRole('tooltip')
    expect(tip).toHaveTextContent('como este projeto vai ser feito')
    expect(tip).toHaveTextContent('Na dúvida, a IA marca decisão.')
  })
})

describe('Story 13.22 · item review (en)', () => {
  it('uses the English labels', () => {
    renderPanel(item({ id: 'p', review_status: 'pending' }))
    expect(buttonNames(reviewBlock('Review'))).toEqual(['How review works', 'Confirm', 'Edit', 'Discard'])
  })
})
