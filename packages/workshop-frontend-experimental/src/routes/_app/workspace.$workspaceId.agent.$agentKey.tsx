import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { formatAsideRef, spotFor, validateAsideParam } from '@/aside/asideItems'
import { asideFor, carryAside, useAsideNavigation } from '@/aside/useAsideNavigation'
import { AgentPane } from '@/automations/AgentPane'
import { usePreferences } from '@/prefs/UserPreferencesContext'

/**
 * One of a workspace's agents (`agentKey`, its spawner's id, as a gadget's settings name it):
 * what it is, and its runs. What its workspace made is shown beside it (`?open=`) as beside the
 * workspace's own page, so that a gadget open beside the workspace or one of its runs stays in
 * sight from there to the agent and back, and a gadget bound to it is shown beside it from its page.
 */
export const Route = createFileRoute('/_app/workspace/$workspaceId/agent/$agentKey')({
  validateSearch: (search: Record<string, unknown>): { open?: string; at?: string } => {
    const open = validateAsideParam(search.open)
    return { open, at: spotFor(search, open) }
  },
  component: WorkspaceAgent,
})

const gadgetOpen = (gadgetId: number) => formatAsideRef({ kind: 'output', workpieceId: gadgetId })

function WorkspaceAgent() {
  const { workspaceId, agentKey } = Route.useParams()
  const navigate = useNavigate()
  const router = useRouter()
  const preferences = usePreferences()
  const aside = useAsideNavigation()
  const toWorkspace = (replace = false) => navigate({ to: '/workspace/$workspaceId', params: { workspaceId }, search: { tab: 'agents', open: carryAside(preferences, router.state.location.search.open, { workspaceId }) }, replace })
  return (
    <AgentPane
      // Keyed, so each workspace reads its own agents rather than showing the previous one's.
      key={workspaceId}
      workspaceId={workspaceId}
      agentKey={agentKey}
      // What is shown beside it goes along: read when asked for, so that showing something does not read its runs again.
      onOpenWorkspace={() => void toWorkspace()}
      // Gone, it is not to be come back to.
      onDeleted={() => void toWorkspace(true)}
      onOpenRun={({ chatId, title }) =>
        navigate({
          to: '/workspace/$workspaceId/chat/$chatId',
          params: { workspaceId, chatId },
          search: { open: carryAside(preferences, router.state.location.search.open, { workspaceId, chatId }) ?? asideFor(preferences, { workspaceId, chatId }) },
          state: { chatTitle: title },
        })
      }
      runHref={(chatId) => router.buildLocation({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId, chatId } }).href}
      // Beside the agent, which stays in sight with the gadget that starts it.
      onOpenGadget={(gadgetId) => aside.show(gadgetOpen(gadgetId), { workspaceId })}
      gadgetHref={(gadgetId) => router.buildLocation({ to: '/workspace/$workspaceId/agent/$agentKey', params: { workspaceId, agentKey }, search: { open: gadgetOpen(gadgetId) } }).href}
    />
  )
}
