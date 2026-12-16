import { createFileRoute, notFound, useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import type { AsideItem } from '@/aside/asideItems'
import { rememberShown } from '@/aside/lastShown'
import { asideFor } from '@/aside/useAsideNavigation'
import { CHAT_SETTINGS_TABS, ChatSettingsPane, type ChatSettingsTab } from '@/chat/ChatSettingsPane'
import { useEscapeBack } from '@/hooks/useEscapeBack'
import { writeLayoutPrefs } from '@/prefs/layoutPrefs'
import { usePreferences } from '@/prefs/UserPreferencesContext'
import { workspaceAddressOf, workspaceIdOf } from '@/workspaces/workspaceUrlIds'

const validateTab = (value: unknown): ChatSettingsTab | undefined =>
  CHAT_SETTINGS_TABS.find((tab) => tab.value === value && value !== 'settings')?.value

/**
 * A chat's settings, opened from its title: what can be done about the chat, or with `?tab=`, what
 * the chat set up to run by itself. Escape goes back to the chat, as its Back button does.
 */
export const Route = createFileRoute('/_app/workspace/$workspaceId/chat/$chatId_/settings')({
  validateSearch: (search: Record<string, unknown>): { tab?: ChatSettingsTab } => ({ tab: validateTab(search.tab) }),
  // The workspace as every page of it has it: named by its id or its url id, and read as its id.
  params: {
    parse: ({ workspaceId, chatId }) => {
      const id = Number(chatId)
      if (!Number.isSafeInteger(id) || id < 0) throw notFound()
      return { workspaceId: workspaceIdOf(workspaceId) ?? workspaceId, chatId: id }
    },
    stringify: ({ workspaceId, chatId }) => ({ workspaceId: workspaceAddressOf(workspaceId), chatId: String(chatId) }),
  },
  component: ChatSettings,
})

function ChatSettings() {
  const { workspaceId, chatId } = Route.useParams()
  const { tab = 'settings' } = Route.useSearch()
  const initialTitle = useLocation({ select: (location) => location.state.chatTitle })
  const navigate = useNavigate()
  const router = useRouter()
  const preferences = usePreferences()
  // The chat, with `open` shown beside it.
  const chat = (open: string | undefined) =>
    ({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId, chatId }, search: { open } }) as const
  // To the chat it was opened from, where it was: the way it came, rather than a step further on.
  const back = () => {
    if (router.state.location.state.fromChat) return router.history.back()
    void navigate(chat(asideFor(preferences, { workspaceId, chatId })))
  }
  useEscapeBack(back)

  return (
    <ChatSettingsPane
      key={`${workspaceId}/${chatId}`}
      workspaceId={workspaceId}
      chatId={chatId}
      initialTitle={initialTitle}
      tab={tab}
      // In place, so that going back leaves the settings rather than going through their tabs.
      onTabChange={(next) =>
        navigate({
          to: '/workspace/$workspaceId/chat/$chatId/settings',
          params: { workspaceId, chatId },
          search: { tab: next === 'settings' ? undefined : next },
          state: (state) => state,
          replace: true,
        })
      }
      // To its workspace's page, which lists what is left, in the deleted chat's place in the history.
      onDeleted={() => navigate({ to: '/workspace/$workspaceId', params: { workspaceId }, replace: true })}
      onBack={back}
      onOpenWorkspace={() => navigate({ to: '/workspace/$workspaceId', params: { workspaceId } })}
      onOpenItem={(item: AsideItem) => {
        rememberShown(preferences, workspaceId, chatId, item.key)
        writeLayoutPrefs({ asideOpen: true })
        void navigate(chat(item.key))
      }}
      itemHref={(item) => router.buildLocation(chat(item.key)).href}
    />
  )
}
