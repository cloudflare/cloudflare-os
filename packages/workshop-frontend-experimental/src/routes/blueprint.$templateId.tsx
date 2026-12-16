import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { TemplatePageView } from '@/library/TemplatePageView'
import { useSharedTemplate } from '@/library/useTemplates'
import { useTemplateDownload } from '@/library/useTemplateDownload'
import { useServerConfig } from '@/rpc/serverConfig'
import { SiteFrame } from '@/rpc/SiteFrame'
import { readToken } from '@/rpc/token'

/**
 * A template's shared link, as the old Workshop made it, which whoever is signed out can open too:
 * the template's page, read through the public API (`getBlueprint`), with nothing that needs an
 * account done in place. Saving it as a file needs none (`downloadBlueprint`), so its more menu
 * has that. Using it, starring it or going on to the rest of the templates goes to
 * the template's page in the app, which signs the visitor in first and then shows it. Whoever is
 * signed in goes there straight away: this browser keeps their session, or Cloudflare Access
 * signed them in before the page loaded.
 */
export const Route = createFileRoute('/blueprint/$templateId')({
  component: SharedTemplatePage,
})

function SharedTemplatePage() {
  const { templateId } = Route.useParams()
  const config = useServerConfig()
  if (readToken() !== null || config?.authMode === 'cfAccess') {
    return <Navigate to="/library/templates/$templateId" params={{ templateId }} replace />
  }
  return (
    <SiteFrame>
      {/* Keyed, so that each template is read on its own rather than showing the one before. */}
      <SignedOutTemplate key={templateId} templateId={templateId} />
    </SiteFrame>
  )
}

const SignedOutTemplate = ({ templateId }: { templateId: string }) => {
  const navigate = useNavigate()
  const shared = useSharedTemplate(templateId, true)
  const template = shared.status === 'ready' ? shared.info : undefined
  useDocumentTitle(template?.metadata.title ?? 'Blueprint')
  const signIn = () => navigate({ to: '/library/templates/$templateId', params: { templateId } })
  const { download, downloading, problem } = useTemplateDownload()
  return (
    <TemplatePageView
      template={template}
      status={shared.status === 'loading' ? { loading: true } : shared.status === 'failed' ? { failed: shared.message } : undefined}
      starred={false}
      onStarredChange={signIn}
      onUse={signIn}
      more={{ onDownload: template && download && (() => download(template)), downloading }}
      problem={problem}
      related={[]}
      onOpenTemplate={({ id }) => navigate({ to: '/blueprint/$templateId', params: { templateId: id } })}
      onBack={() => navigate({ to: '/library/templates' })}
    />
  )
}
