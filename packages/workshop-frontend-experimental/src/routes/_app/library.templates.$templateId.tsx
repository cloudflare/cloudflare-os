import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { itemPage } from '@/aside/asideItems'
import { useEscapeBack } from '@/hooks/useEscapeBack'
import { TemplatePane } from '@/library/TemplatePane'

/**
 * One template's own page, opened from where the templates are listed. Using it shows what it
 * made. Escape goes back to where they are listed, as its Back button does.
 */
export const Route = createFileRoute('/_app/library/templates/$templateId')({
  component: TemplatePage,
})

function TemplatePage() {
  const { templateId } = Route.useParams()
  const navigate = useNavigate()
  const router = useRouter()
  const back = () => void navigate({ to: '/library/templates' })
  useEscapeBack(back)
  return (
    <TemplatePane
      templateId={templateId}
      onOpenTemplate={({ id }) => navigate({ to: '/library/templates/$templateId', params: { templateId: id } })}
      templateHref={({ id }) => router.buildLocation({ to: '/library/templates/$templateId', params: { templateId: id } }).href}
      onBack={back}
      onMade={({ workspaceId, gadgetId, app }) => navigate(itemPage(workspaceId, { kind: 'output', workpieceId: gadgetId }, app))}
    />
  )
}
