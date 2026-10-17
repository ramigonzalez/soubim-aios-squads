import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from 'react-query'
import i18n from '../../i18n'
import FathomMeetings from '../../pages/FathomMeetings'
import { integrationsService } from '../../services/integrationsService'
import type { FathomImport, FathomMeeting, FathomStatus } from '../../types/integrations'

vi.mock('../../services/integrationsService', () => ({
  integrationsService: {
    getFathomStatus: vi.fn(),
    listFathomMeetings: vi.fn(),
    getFathomImportProjects: vi.fn(),
    importFathomMeeting: vi.fn(),
    retryFathomImport: vi.fn(),
    requestFathomPreview: vi.fn(),
    getFathomPreviews: vi.fn(),
    listFathomUnassigned: vi.fn().mockResolvedValue([]),
  },
}))

type Mocked = ReturnType<typeof vi.fn>
const service = integrationsService as unknown as Record<
  'getFathomStatus' | 'listFathomMeetings' | 'getFathomImportProjects' | 'importFathomMeeting' | 'retryFathomImport' | 'requestFathomPreview' | 'getFathomPreviews',
  Mocked
>

const connected: FathomStatus = {
  configured: true,
  connected: true,
  needs_reconnect: false,
  account_label: 'rami@example.com',
  connected_at: '2026-10-06T12:00:00',
}

function meeting(overrides: Partial<FathomMeeting> = {}): FathomMeeting {
  return {
    recording_id: '123',
    title: 'Coordenação Edifício Aurora',
    started_at: '2026-10-01T13:00:00Z',
    duration_minutes: 98,
    invitees: [
      { name: 'Ana Souza', email: 'ana@example.com' },
      { name: 'Bruno', email: 'bruno@example.com' },
    ],
    recorded_by: { name: 'Rami', email: 'rami@example.com' },
    share_url: 'https://fathom.video/share/abc',
    imports: [],
    ...overrides,
  }
}

function anImport(overrides: Partial<FathomImport> = {}): FathomImport {
  return {
    id: 'imp-1',
    project_id: 'p1',
    project_name: 'Edifício Aurora',
    state: 'imported',
    source_id: 'imp-1',
    source_status: 'pending',
    job: null,
    error: null,
    can_retry: false,
    ...overrides,
  }
}

function renderPage(status: Partial<FathomStatus> = {}) {
  service.getFathomStatus.mockResolvedValue({ ...connected, ...status })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <FathomMeetings />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/** Picks a project in the dialog's Radix Select (combobox → option). */
async function chooseProject(dialog: HTMLElement, name: string) {
  await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Project' }))
  await userEvent.click(await screen.findByRole('option', { name }))
}

describe('FathomMeetings (Story 13.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.releasePointerCapture = () => undefined
    Element.prototype.scrollIntoView = () => undefined
    service.getFathomImportProjects.mockResolvedValue([
      { id: 'p1', name: 'Edifício Aurora', can_share: true },
      { id: 'p2', name: 'Casa Verde', can_share: false },
    ])
  })

  it("lists the user's meetings with date, duration and invitees", async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
    renderPage()
    expect(await screen.findByText('Coordenação Edifício Aurora')).toBeInTheDocument()
    expect(screen.getByText(/98 min · 2 invitees/)).toBeInTheDocument()
    expect(screen.getByText('Ana Souza, Bruno')).toBeInTheDocument()
    expect(service.listFathomMeetings).toHaveBeenCalledWith(undefined)
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('marks meetings already imported, with the meeting status', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting({ imports: [anImport()] })], next_cursor: null })
    renderPage()
    expect(await screen.findByText('Imported into Edifício Aurora')).toBeInTheDocument()
    expect(screen.getByText('Pending')).toBeInTheDocument()
  })

  it('shows the thumbnail of an imported meeting, lazy-loaded, with alt text (Story 13.12)', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting({ imports: [anImport({ thumbnail_url: 'https://storage.test/t.jpg' })] })],
      next_cursor: null,
    })
    renderPage()
    const img = await screen.findByRole('img', { name: 'Thumbnail of Coordenação Edifício Aurora' })
    expect(img).toHaveAttribute('src', 'https://storage.test/t.jpg')
    expect(img).toHaveAttribute('loading', 'lazy')
    expect(screen.queryByTestId('meeting-thumbnail-placeholder')).not.toBeInTheDocument()
  })

  it('shows a placeholder with duration and platform for a meeting not imported yet (Story 13.12)', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting({ platform: 'zoom' })], next_cursor: null })
    renderPage()
    const placeholder = await screen.findByTestId('meeting-thumbnail-placeholder')
    expect(within(placeholder).getByText('Zoom')).toBeInTheDocument()
    expect(within(placeholder).getByText('98 min')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })

  it('falls back to the placeholder when the image fails to load (Story 13.12)', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting({ imports: [anImport({ thumbnail_url: 'https://storage.test/expired.jpg' })] })],
      next_cursor: null,
    })
    renderPage()
    fireEvent.error(await screen.findByRole('img'))
    expect(await screen.findByTestId('meeting-thumbnail-placeholder')).toBeInTheDocument()
  })

  it('shows imports in progress with the worker badge', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting({
        imports: [anImport({
          state: 'queued', source_id: null, source_status: null,
          job: { status: 'queued', attempts: 1, max_attempts: 5, run_after: null, last_error: 'still preparing' },
        })],
      })],
      next_cursor: null,
    })
    renderPage()
    expect(await screen.findByText('Importing into Edifício Aurora')).toBeInTheDocument()
    expect(screen.getByText('Retrying (2/5)')).toBeInTheDocument()
  })

  it('loads the next page with the cursor', async () => {
    service.listFathomMeetings
      .mockResolvedValueOnce({ items: [meeting()], next_cursor: 'cur-2' })
      .mockResolvedValueOnce({ items: [meeting({ recording_id: '456', title: 'Entrevista' })], next_cursor: null })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Entrevista')).toBeInTheDocument()
    expect(service.listFathomMeetings).toHaveBeenLastCalledWith('cur-2')
    expect(screen.getByText('Coordenação Edifício Aurora')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('searches loaded meetings by title and participant', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting(), meeting({ recording_id: '456', title: 'Entrevista', invitees: [{ name: 'Carla', email: null }] })],
      next_cursor: null,
    })
    renderPage()
    const search = await screen.findByPlaceholderText('Search by title or participant')
    await userEvent.type(search, 'carla')
    expect(screen.getByText('Entrevista')).toBeInTheDocument()
    expect(screen.queryByText('Coordenação Edifício Aurora')).not.toBeInTheDocument()
    await userEvent.clear(search)
    await userEvent.type(search, 'nothing-like-this')
    expect(screen.getByText('No loaded meeting matches the search.')).toBeInTheDocument()
  })

  it('imports into the chosen project; projects that already have it are disabled', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting({ imports: [anImport()] })], next_cursor: null })
    service.importFathomMeeting.mockResolvedValue(anImport({ id: 'imp-2', project_id: 'p2', state: 'queued' }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Import: Coordenação Edifício Aurora' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    await userEvent.click(await within(dialog).findByRole('combobox', { name: 'Project' }))
    expect(await screen.findByRole('option', { name: 'Edifício Aurora (already imported)' })).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(screen.getByRole('option', { name: 'Casa Verde' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Import' }))

    await waitFor(() => expect(service.importFathomMeeting).toHaveBeenCalledWith({ recording_id: '123', project_id: 'p2', visibility: 'internal' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(service.listFathomMeetings).toHaveBeenCalledTimes(2)) // refreshed
  })

  it('imports as shared when chosen (Story 12.4); internal is the default', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
    service.importFathomMeeting.mockResolvedValue(anImport({ state: 'queued', visibility: 'shared' }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Import: Coordenação Edifício Aurora' }))
    const dialog = await screen.findByRole('dialog')
    await chooseProject(dialog, 'Edifício Aurora')
    const internal = within(dialog).getByRole('radio', { name: /Internal/ })
    const shared = within(dialog).getByRole('radio', { name: /Shared/ })
    expect(internal).toBeChecked()
    await userEvent.click(shared)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Import' }))
    await waitFor(() =>
      expect(service.importFathomMeeting).toHaveBeenCalledWith({ recording_id: '123', project_id: 'p1', visibility: 'shared' })
    )
  })

  it('shared is disabled where the user is not an admin of their organization', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Import: Coordenação Edifício Aurora' }))
    const dialog = await screen.findByRole('dialog')
    await chooseProject(dialog, 'Edifício Aurora')
    await userEvent.click(within(dialog).getByRole('radio', { name: /Shared/ }))
    await chooseProject(dialog, 'Casa Verde')
    expect(within(dialog).getByRole('radio', { name: /Shared/ })).toBeDisabled()
    expect(within(dialog).getByRole('radio', { name: /Internal/ })).toBeChecked()
    expect(within(dialog).getByText('Only admins of your organization can import a meeting as shared.')).toBeInTheDocument()
  })

  it('shows why an import was refused', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
    service.importFathomMeeting.mockRejectedValue({ response: { status: 409, data: { detail: { code: 'already_imported' } } } })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Import: Coordenação Edifício Aurora' }))
    const dialog = await screen.findByRole('dialog')
    await chooseProject(dialog, 'Edifício Aurora')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('This meeting is already imported into this project.')
  })

  it('shows a failed import with its error and lets the importer retry', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting({
        imports: [anImport({
          state: 'failed', source_id: null, source_status: null, can_retry: true,
          error: 'Fathom has no media for this recording (HTTP 422)',
        })],
      })],
      next_cursor: null,
    })
    service.retryFathomImport.mockResolvedValue(anImport({ state: 'queued' }))
    renderPage()
    expect(await screen.findByText('Import into Edifício Aurora failed')).toBeInTheDocument()
    expect(screen.getByText('Fathom has no media for this recording (HTTP 422)')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(service.retryFathomImport).toHaveBeenCalledWith('imp-1'))
  })

  it('no retry button for imports made by somebody else', async () => {
    service.listFathomMeetings.mockResolvedValue({
      items: [meeting({ imports: [anImport({ state: 'failed', source_id: null, source_status: null, error: 'x' })] })],
      next_cursor: null,
    })
    renderPage()
    expect(await screen.findByText('Import into Edifício Aurora failed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('asks to connect or reconnect instead of listing', async () => {
    renderPage({ connected: false })
    expect(await screen.findByText('Connect your Fathom account to see your meetings.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to Integrations' })).toHaveAttribute('href', '/settings/integrations')
    expect(service.listFathomMeetings).not.toHaveBeenCalled()
  })

  it('a reconnect answer from the list shows the reconnect message', async () => {
    service.listFathomMeetings.mockRejectedValue({ response: { status: 409, data: { detail: 'needs_reconnect' } } })
    renderPage()
    expect(await screen.findByText('The Fathom connection expired. Reconnect your account.')).toBeInTheDocument()
  })

  it('empty account', async () => {
    service.listFathomMeetings.mockResolvedValue({ items: [], next_cursor: null })
    renderPage()
    expect(await screen.findByText('No meetings found in your Fathom account.')).toBeInTheDocument()
  })

  describe('on-demand previews (Story 13.15)', () => {
    afterEach(() => vi.useRealTimers())

    it('offers "Generate preview" on a not-imported meeting only, and shows a spinner after the click', async () => {
      service.listFathomMeetings.mockResolvedValue({
        items: [meeting(), meeting({ recording_id: '456', title: 'Importada', imports: [anImport()] })],
        next_cursor: null,
      })
      service.requestFathomPreview.mockResolvedValue({ status: 'queued', url: null })
      service.getFathomPreviews.mockResolvedValue({ '123': { status: 'queued', url: null } })
      renderPage()
      expect(await screen.findAllByRole('button', { name: /^Generate preview/ })).toHaveLength(1)

      await userEvent.click(screen.getByRole('button', { name: 'Generate preview: Coordenação Edifício Aurora' }))

      expect(service.requestFathomPreview).toHaveBeenCalledWith('123')
      expect(await screen.findByText('Generating preview… (~1 min)')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Generate preview/ })).not.toBeInTheDocument()
    })

    it('polls every 10 s and shows the image when ready', async () => {
      service.listFathomMeetings.mockResolvedValue({
        items: [meeting({ preview: { status: 'processing', url: null } })],
        next_cursor: null,
      })
      service.getFathomPreviews
        .mockResolvedValueOnce({ '123': { status: 'processing', url: null } })
        .mockResolvedValue({ '123': { status: 'ready', url: 'https://storage.test/p.jpg' } })
      vi.useFakeTimers({ toFake: ['setInterval'] })
      renderPage()
      expect(await screen.findByText('Generating preview… (~1 min)')).toBeInTheDocument()
      expect(service.getFathomPreviews).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(10_000)

      const img = await screen.findByRole('img', { name: 'Preview of Coordenação Edifício Aurora' })
      expect(img).toHaveAttribute('src', 'https://storage.test/p.jpg')
      expect(img).toHaveAttribute('loading', 'lazy')
      expect(screen.queryByText('Generating preview… (~1 min)')).not.toBeInTheDocument()
      expect(service.getFathomPreviews).toHaveBeenCalledWith(['123'])
    })

    it('shows the image of a ready preview from the list, without polling', async () => {
      service.listFathomMeetings.mockResolvedValue({
        items: [meeting({ preview: { status: 'ready', url: 'https://storage.test/p.jpg' } })],
        next_cursor: null,
      })
      renderPage()
      expect(await screen.findByRole('img', { name: 'Preview of Coordenação Edifício Aurora' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Generate preview/ })).not.toBeInTheDocument()
      expect(service.getFathomPreviews).not.toHaveBeenCalled()
    })

    it('a failed preview offers "Try again"', async () => {
      service.listFathomMeetings.mockResolvedValue({
        items: [meeting({ preview: { status: 'failed', url: null } })],
        next_cursor: null,
      })
      service.requestFathomPreview.mockResolvedValue({ status: 'queued', url: null })
      service.getFathomPreviews.mockResolvedValue({ '123': { status: 'queued', url: null } })
      renderPage()
      expect(await screen.findByText('The preview could not be generated.')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Try again: Coordenação Edifício Aurora' }))
      expect(service.requestFathomPreview).toHaveBeenCalledWith('123')
      expect(await screen.findByText('Generating preview… (~1 min)')).toBeInTheDocument()
    })

    it('answers a 429 with a friendly message and keeps the button', async () => {
      service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
      service.requestFathomPreview.mockRejectedValue({ response: { status: 429 } })
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: /^Generate preview/ }))
      expect(await screen.findByRole('alert')).toHaveTextContent('You already have 3 previews being generated')
      expect(screen.getByRole('button', { name: /^Generate preview/ })).toBeInTheDocument()
    })

    it('labels the preview controls in pt-BR', async () => {
      await i18n.changeLanguage('pt-BR')
      try {
        service.listFathomMeetings.mockResolvedValue({ items: [meeting()], next_cursor: null })
        renderPage()
        expect(await screen.findByRole('button', { name: /^Gerar prévia/ })).toBeInTheDocument()
      } finally {
        await i18n.changeLanguage('en')
      }
    })
  })

  describe('in Portuguese', () => {
    afterEach(() => i18n.changeLanguage('en'))

    it('labels the page in pt-BR', async () => {
      await i18n.changeLanguage('pt-BR')
      service.listFathomMeetings.mockResolvedValue({ items: [meeting({ imports: [anImport()] })], next_cursor: 'c' })
      renderPage()
      expect(await screen.findByRole('heading', { name: 'Reuniões do Fathom' })).toBeInTheDocument()
      expect(await screen.findByText('Importada em Edifício Aurora')).toBeInTheDocument()
      expect(screen.getByText(/98 min · 2 convidados/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Carregar mais' })).toBeInTheDocument()
    })
  })
})
