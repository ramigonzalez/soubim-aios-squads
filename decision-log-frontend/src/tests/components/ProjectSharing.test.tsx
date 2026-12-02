import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from 'react-query'
import i18n from '../../i18n'
import ProjectSharing from '../../components/organisms/ProjectSharing'
import type { ProjectOrganization } from '../../hooks/useProjectOrganizations'

vi.mock('../../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}))

import api from '../../services/api'

const mockedApi = vi.mocked(api)

const owner: ProjectOrganization = {
  organization_id: 'org-atelier',
  name: 'Atelier Norte',
  slug: 'atelier-norte',
  access: 'owner',
  invited_by: null,
  created_at: null,
}
const horizonte: ProjectOrganization = {
  organization_id: 'org-horizonte',
  name: 'Construtora Horizonte',
  slug: 'horizonte',
  access: 'viewer',
  invited_by: 'user-1',
  created_at: '2026-10-06T10:00:00Z',
}

function renderSharing() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ProjectSharing projectId="p1" />
    </QueryClientProvider>
  )
}

function listReturns(organizations: ProjectOrganization[]) {
  mockedApi.get.mockResolvedValue({ data: { organizations } })
}

describe('ProjectSharing (Story 12.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Radix Select uses pointer capture and scrollIntoView, which happy-dom lacks
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.releasePointerCapture = () => undefined
    Element.prototype.scrollIntoView = () => undefined
  })

  it('lists the owner and shared organizations', async () => {
    listReturns([owner, horizonte])
    renderSharing()
    expect(await screen.findByText('Organizations with access')).toBeInTheDocument()
    expect(mockedApi.get).toHaveBeenCalledWith('/projects/p1/organizations')
    expect(screen.getByText('Atelier Norte')).toBeInTheDocument()
    expect(screen.getByText('Owner')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Access for Construtora Horizonte' })).toHaveTextContent('Viewer')
    // the owner cannot be changed or removed
    expect(screen.queryByLabelText('Access for Atelier Norte')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Remove Atelier Norte')).not.toBeInTheDocument()
  })

  it('renders nothing when the user cannot manage shares', async () => {
    mockedApi.get.mockRejectedValue({ response: { status: 403 } })
    const { container } = renderSharing()
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalled())
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })

  it('invites an organization by identifier', async () => {
    listReturns([owner])
    mockedApi.post.mockResolvedValue({ data: { ...horizonte, access: 'contributor' } })
    renderSharing()
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Organization identifier'), ' horizonte ')
    await user.click(screen.getByRole('combobox', { name: 'Access level' }))
    await user.click(await screen.findByRole('option', { name: 'Contributor' }))
    await user.click(screen.getByRole('button', { name: 'Invite' }))
    await waitFor(() =>
      expect(mockedApi.post).toHaveBeenCalledWith('/projects/p1/organizations', {
        organization_slug: 'horizonte',
        access: 'contributor',
      })
    )
    expect(mockedApi.get).toHaveBeenCalledTimes(2) // list refreshed
  })

  it('shows an error when the organization does not exist', async () => {
    listReturns([owner])
    mockedApi.post.mockRejectedValue({ response: { status: 404 } })
    renderSharing()
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Organization identifier'), 'nope')
    await user.click(screen.getByRole('button', { name: 'Invite' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No organization with this identifier.')
  })

  it('changes access and removes an organization', async () => {
    listReturns([owner, horizonte])
    mockedApi.patch.mockResolvedValue({ data: { ...horizonte, access: 'contributor' } })
    mockedApi.delete.mockResolvedValue({ data: {} })
    renderSharing()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('combobox', { name: 'Access for Construtora Horizonte' }))
    await user.click(await screen.findByRole('option', { name: 'Contributor' }))
    await waitFor(() => expect(mockedApi.patch).toHaveBeenCalledWith('/projects/p1/organizations/org-horizonte', { access: 'contributor' }))
    await user.click(screen.getByRole('button', { name: 'Remove Construtora Horizonte' }))
    // destructive: a Dialog that names the action, nothing removed yet
    expect(await screen.findByRole('dialog')).toHaveTextContent('Remove Construtora Horizonte from this project?')
    expect(mockedApi.delete).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Remove access' }))
    await waitFor(() => expect(mockedApi.delete).toHaveBeenCalledWith('/projects/p1/organizations/org-horizonte'))
  })

  describe('in Portuguese', () => {
    afterEach(() => i18n.changeLanguage('en'))

    it('uses the pt-BR section title', async () => {
      await i18n.changeLanguage('pt-BR')
      listReturns([owner, horizonte])
      renderSharing()
      expect(await screen.findByText('Organizações com acesso')).toBeInTheDocument()
      expect(screen.getByText('Proprietária')).toBeInTheDocument()
    })
  })
})
