import { useTranslation } from 'react-i18next'
import { CompanyInvitations } from '../components/organisms/CompanyInvitations'
import { PlatformOrganizations } from '../components/organisms/PlatformOrganizations'
import { ProcessingHealth } from '../components/organisms/ProcessingHealth'
import { SiteLeads } from '../components/organisms/SiteLeads'
import { PageContainer, PageHeader } from '../components/templates/PageContainer'

/**
 * /platform (Story 12.13): the platform operator's page. Guarded by `PlatformRoute` (frontend) and
 * by `users.is_platform_operator` on every `/api/platform/*` call (backend).
 * Promem revamp Phase 4c: page anatomy (eyebrow, h1, description) and section blocks.
 * Phase 5: Pedidos do site (landing page contact form requests).
 * Stories 13.19 / 13.20: IA e processamento (OpenRouter credit, processing failures and alerts).
 */
export default function Platform() {
  const { t } = useTranslation('platform')

  return (
    <PageContainer>
      <PageHeader eyebrow={t('eyebrow')} title={t('title')} description={t('subtitle')} />
      <ProcessingHealth />
      <PlatformOrganizations />
      <CompanyInvitations />
      <SiteLeads />
    </PageContainer>
  )
}
