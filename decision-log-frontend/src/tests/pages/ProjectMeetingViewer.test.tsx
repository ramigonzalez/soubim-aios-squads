/**
 * Story 13.22: meeting viewer fixes — the recording plays (absolute S3 URL), an item
 * row or tick seeks and plays, the open item panel follows the clicked item, and the
 * summary keeps its line breaks and lists (pt-BR).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import * as apiModule from '../../services/api'
import { ToastProvider, TooltipProvider } from '../../design-system'
import ProjectMeetingViewer from '../../pages/ProjectMeetingViewer'
import { usePortuguese } from '../design-system/render'
import { item, PROJECT } from '../project/fixtures'

vi.mock('../../services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), defaults: {} } }))
const api = apiModule.default as unknown as Record<'get' | 'post' | 'put' | 'patch', ReturnType<typeof vi.fn>>

const TRANSCRIPT = '0:05 - Gabriela\n  Vamos começar.\n5:30 - Carlos\n  Proponho C50 nos pilares.\n9:00 - Ana\n  Ok.'
const SOURCE = { id: 's1', title: 'Revisão do projeto estrutural', type: 'meeting' as const, occurred_at: '2026-02-06T10:00:00' }
const ITEMS = [
  item({ id: 'c50', statement: 'Concreto C50 nos pilares', timestamp: '5:32', source: SOURCE }),
  item({ id: 'act', statement: 'Enviar memorial', item_type: 'action_item', timestamp: '9:05', source: SOURCE }),
]
const S3_URL = 'https://promem-recordings.s3.amazonaws.com/s1.mp4?X-Amz-Signature=abc'
const NEW_SUMMARY =
  'Revisão da estrutura do pódio com a construtora.\n\nDecisões\n- Concreto C50 nos pilares\n- Manter a malha de pilares\n\nPendências\n- Carlos envia o memorial até sexta'

let meeting: Record<string, unknown>

function mockApi() {
  api.get.mockImplementation((url: string) => {
    const data = (() => {
      if (url === '/projects/p1') return PROJECT
      if (url === '/projects/p1/participants') return { participants: [] }
      if (url === '/sources/s1/meeting') return meeting
      if (url.startsWith('/projects/p1/items?')) return { items: ITEMS, total: ITEMS.length, limit: 200, offset: 0 }
      if (url.startsWith('/sources/s1/extraction-runs')) return { runs: [], latest_job: null }
      if (url.endsWith('/similar')) return { items: [] }
      throw new Error(`unexpected GET ${url}`)
    })()
    return Promise.resolve({ data })
  })
}

function Where() {
  const location = useLocation()
  return <p data-testid="where">{`${location.pathname}${location.search}`}</p>
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/projects/:id/meetings/:sourceId" element={<><ProjectMeetingViewer /><Where /></>} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

const where = () => new URLSearchParams(screen.getByTestId('where').textContent!.split('?')[1] ?? '')
const itemsAside = async () => (await screen.findByRole('heading', { name: /Itens extraídos/ })).closest('aside')!
const panelTitle = () => screen.getByRole('dialog').querySelector('h2')?.textContent

describe('Story 13.22 · meeting viewer', () => {
  usePortuguese()
  let play: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    Element.prototype.scrollTo = vi.fn()
    play = vi.fn().mockResolvedValue(undefined)
    HTMLMediaElement.prototype.play = play as unknown as HTMLMediaElement['play']
    meeting = {
      id: 's1', project_id: 'p1', title: 'Revisão do projeto estrutural', source_type: 'meeting', occurred_at: '2026-02-06T10:00:00',
      duration_minutes: 45, summary: NEW_SUMMARY, transcript: TRANSCRIPT, recording: { type: 'file', url: S3_URL }, visibility: 'internal',
    }
    mockApi()
  })

  it('plays a presigned S3 recording from its own URL', async () => {
    renderAt('/projects/p1/meetings/s1')
    expect(await screen.findByTestId('meeting-video')).toHaveAttribute('src', S3_URL)
  })

  describe('item row click', () => {
    it('with the panel closed: seeks and plays, and does not open the panel', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/meetings/s1')
      await user.click(await within(await itemsAside()).findByRole('button', { name: /Enviar memorial/ }))
      expect(where().get('t')).toBe('545')
      expect(where().get('item')).toBeNull()
      expect((screen.getByTestId('meeting-video') as HTMLVideoElement).currentTime).toBe(545)
      expect(play).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('with the panel open: the panel follows the clicked item, and the video seeks and plays', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/meetings/s1')
      const aside = await itemsAside()
      await user.click((await within(aside).findAllByRole('button', { name: 'Detalhe' }))[0])
      expect(where().get('item')).toBe('c50')
      expect(panelTitle()).toBe('Concreto C50 nos pilares')

      await user.click(within(aside).getByRole('button', { name: /Enviar memorial/ }))
      expect(where().get('item')).toBe('act')
      expect(where().get('t')).toBe('545')
      expect(panelTitle()).toBe('Enviar memorial')
      expect(play).toHaveBeenCalledTimes(1)
    })
  })

  describe('player tick click', () => {
    it('with the panel closed: seeks and plays only', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/meetings/s1')
      await user.click(await screen.findByRole('button', { name: '00:05:32 · Concreto C50 nos pilares' }))
      expect(where().get('t')).toBe('332')
      expect(where().get('item')).toBeNull()
      expect(play).toHaveBeenCalledTimes(1)
    })

    it('with the panel open: switches the panel to the tick’s item', async () => {
      const user = userEvent.setup()
      renderAt('/projects/p1/meetings/s1?item=c50')
      await waitFor(() => expect(panelTitle()).toBe('Concreto C50 nos pilares'))
      await user.click(await screen.findByRole('button', { name: '00:09:05 · Enviar memorial' }))
      expect(where().get('item')).toBe('act')
      expect(where().get('t')).toBe('545')
      expect(panelTitle()).toBe('Enviar memorial')
      expect(play).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps playing from a transcript turn', async () => {
    const user = userEvent.setup()
    renderAt('/projects/p1/meetings/s1')
    await user.click(await screen.findByRole('button', { name: 'Ir para 00:05:30' }))
    expect(play).toHaveBeenCalled()
  })

  it('renders the summary context line, headings and lists', async () => {
    renderAt('/projects/p1/meetings/s1')
    const summary = await screen.findByTestId('summary-text')
    expect(within(summary).getByText('Revisão da estrutura do pódio com a construtora.')).toBeInTheDocument()
    expect(within(summary).getByText('Decisões')).toBeInTheDocument()
    expect(within(summary).getByText('Pendências')).toBeInTheDocument()
    const lists = within(summary).getAllByRole('list')
    expect(lists).toHaveLength(2)
    expect(within(lists[0]).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Concreto C50 nos pilares', 'Manter a malha de pilares'])
    expect(within(lists[1]).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Carlos envia o memorial até sexta'])
  })

  it('still renders an older one-paragraph summary as one paragraph', async () => {
    meeting = { ...meeting, summary: 'Definição da estrutura do pódio. Carlos envia o memorial até sexta.' }
    renderAt('/projects/p1/meetings/s1')
    const summary = await screen.findByTestId('summary-text')
    expect(within(summary).getByText('Definição da estrutura do pódio. Carlos envia o memorial até sexta.').tagName).toBe('P')
    expect(within(summary).queryByRole('list')).not.toBeInTheDocument()
  })
})
