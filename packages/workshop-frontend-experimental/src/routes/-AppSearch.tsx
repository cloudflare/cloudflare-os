import { useEffect } from 'react'
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import {
  AppWindowIcon, LibrariesIcon, FlashIcon, Folder02Icon, PencilEdit02Icon, PuzzleIcon, Settings01Icon,
  Store02Icon,
} from '@/components/icons'
import { SearchDialog, type SearchEntry } from '@/blocks/SearchDialog'
import { MaskIcon } from '@/components/MaskIcon'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { outputPage } from '@/aside/asideItems'
import { useApi } from '@/rpc/ApiContext'
import { connectionEntries } from '@/connections/connectionEntries'
import type { Connection } from '@/connections/connectionList'
import { useGatekeeperApps } from '@/gatekeeperApps/GatekeeperAppsContext'
import { libraryEntries } from '@/library/libraryEntries'
import { useGadgetLooks } from '@/library/useGadgetLooks'
import { useLibrary } from '@/library/OutputsFeedContext'
import { formatEntries, templateEntries } from '@/library/templateSearchEntries'
import { useOutputFormats } from '@/library/useOutputFormats'
import { useTemplates } from '@/library/useTemplates'
import { adminSectionEntries } from '@/settings/admin/adminSearchEntries'
import type { AdminSection } from '@/settings/admin/adminSections'
import { useIsAdmin } from '@/settings/admin/useIsAdmin'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useSettingsSearchEntries } from '@/settings/search/useSettingsSearchEntries'
import type { SettingsSection } from '@/settings/settingsSections'
import { shareStanding } from '@/workspaces/sharingRules'
import { workspaceActionEntries } from '@/workspaces/workspaceActionEntries'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { formatActivity } from '@gadgets/ui'
import { useWorkspaceLooks } from '@/workspaces/useWorkspaceLooks'
import { workspaceLabel } from '@/workspaces/workspaceLabel'
import { joinedWorkspaces } from '@/workspaces/workspaceList'
import { suggestedEntries, type SuggestedContext } from './-appSearchSuggestions'
import type { NewChatSearch } from './_app/index'
import { atSettingsStart } from './-settingsSteps'

/**
 * Search, from the sidebar or ⌘K (Ctrl+K) anywhere: the app's own pages and every workspace, from
 * the list the sidebar already has, the connections, the settings that can be changed in place,
 * everything the user has made, something new as one of the deployment's formats, and the
 * templates by name, so that it is a control panel as well. What the settings, the library, the
 * formats and the templates need read from the server is read as it opens.
 */
/**
 * Where the user is, if that is in a workspace's chat or on its page: what search can do there, which
 * it cannot elsewhere. The page's own ways to do it are given, as they carry what is shown beside it.
 */
export type SearchContext = { workspaceId: string; onNewChat: () => void } & ({ kind: 'chat' } | { kind: 'workspace'; onInvite: () => void })

export const AppSearch = ({ open, onOpenChange, connections, context }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What the sidebar has already read of the services, so that offering them reads nothing. */
  connections: readonly Connection[]
  context: SearchContext | undefined
}) => {
  const navigate = useNavigate()
  const { user } = useApi()
  const workspaces = useWorkspaces()
  const looks = useWorkspaceLooks()
  // The gatekeepers' apps, as the settings list them.
  const apps = useGatekeeperApps()
  // A tool's app is one of the settings.
  const inSettings = useRouterState({ select: ({ location }) => location.pathname.startsWith('/settings') || location.pathname.startsWith('/apps/') })
  // Where a chat is started already, home, in a workspace or not, so that another is not offered there.
  const startsChat = useRouterState({ select: ({ location }) => location.pathname === '/' })
  // As the sidebar's own parts do: in place where the settings are open already, so that going back leaves them.
  const router = useRouter()
  const openSection = (section: SettingsSection) => {
    if (!inSettings) return void navigate({ to: '/settings', search: { section }, state: { settingsOpenedHere: true } })
    atSettingsStart(router.history, router.state.location.state,
        () => void navigate({ to: '/settings', search: { section }, replace: true, state: true }))
  }
  const openSettings = () => {
    if (!inSettings) return void navigate({ to: '/settings', state: { settingsOpenedHere: true } })
    atSettingsStart(router.history, router.state.location.state, () => void navigate({ to: '/settings', replace: true, state: true }))
  }
  const openApp = (appId: string) => {
    if (!inSettings) return void navigate({ to: '/apps/$appId', params: { appId }, state: { settingsOpenedHere: true } })
    atSettingsStart(router.history, router.state.location.state,
        () => void navigate({ to: '/apps/$appId', params: { appId }, replace: true, state: true }))
  }
  const settings = useSettingsSearchEntries(open, openSection)
  // The admin area, for one of the deployment's admins, opened and chosen in as the settings are.
  const admin = useIsAdmin()
  const feedbackShown = useFeedbackReportsShown()
  const inAdmin = useRouterState({ select: ({ location }) => location.pathname.startsWith('/admin') })
  const openAdminSection = (section: AdminSection) => {
    if (!inAdmin) return void navigate({ to: '/admin', search: { section }, state: { settingsOpenedHere: true } })
    atSettingsStart(router.history, router.state.location.state,
        () => void navigate({ to: '/admin', search: { section }, replace: true, state: true }))
  }
  // Everything the user has made, found by typing, from the library the app keeps live.
  const library = useLibrary()
  const gadgetLook = useGadgetLooks()
  const made = libraryEntries(library.status === 'ready' ? library.outputs : [], (output) => void navigate(outputPage(output)), gadgetLook)
  // Something new as one of the deployment's formats, and the templates by name, both found by
  // typing, and read while search is open. A format is asked for by the first message of a new
  // chat, as the library's New menu starts one: where one is being started already, in place, so
  // that what is written and the workspace chosen stay.
  const formats = useOutputFormats(open)
  const templates = useTemplates(open)
  const openTemplate = (templateId: string) => void navigate({ to: '/library/templates/$templateId', params: { templateId } })
  const startAs = formatEntries(
    formats,
    (format) => void navigate(startsChat ? { to: '/', search: (previous: NewChatSearch) => ({ ...previous, format }), replace: true } : { to: '/', search: { format } }),
    openTemplate,
  )
  const startFrom = templateEntries(templates.state.status === 'ready' ? templates.state.templates : [], openTemplate)
  // Each opens its own dialog on the Connections page, which is where what a service is given access to is chosen.
  const connect = connectionEntries(connections, (key) => void navigate({ to: '/connections', search: { open: key } }))

  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      event.preventDefault()
      onOpenChange(!open)
    }
    window.addEventListener('keydown', pressed)
    return () => window.removeEventListener('keydown', pressed)
  }, [open, onOpenChange])

  // With the icons the sidebar gives them, so each is known by it here too.
  // Those gone to most, which are offered before anything is typed.
  const mainPages: SearchEntry[] = [
    { key: 'workspaces', group: 'Go to', title: 'Workspaces', icon: <Folder02Icon />, onSelect: () => void navigate({ to: '/workspaces' }) },
    { key: 'library', group: 'Go to', title: 'Library', keywords: ['apps', 'gadgets', 'files', 'automations'], icon: <LibrariesIcon />, onSelect: () => void navigate({ to: '/library', state: { resetLibrarySearch: Date.now() } }) },
  ]
  // The first of what is offered before anything is typed, where there is nothing nearer to start one in.
  const newChatPage: SearchEntry = { key: 'new-chat', group: 'Go to', title: 'New chat', keywords: ['home', 'start'], icon: <PencilEdit02Icon />, onSelect: () => void navigate({ to: '/' }) }
  // Offered with the settings that are reached for, as the way to the rest of them.
  const settingsPage: SearchEntry = { key: 'settings', group: 'Go to', title: 'Settings', keywords: ['profile', 'models', 'preferences'], icon: <Settings01Icon />, onSelect: openSettings }
  // Found by typing.
  const morePages: SearchEntry[] = [
    { key: 'automations', group: 'Go to', title: 'Automations', detail: 'Library', keywords: ['scheduled tasks', 'schedules', 'triggers', 'hooks'], icon: <FlashIcon />, onSelect: () => void navigate({ to: '/library', search: { tab: 'automations' }, state: { resetLibrarySearch: Date.now() } }) },
    { key: 'templates', group: 'Go to', title: 'Blueprints', keywords: ['store', 'discover', 'templates'], icon: <Store02Icon />, onSelect: () => void navigate({ to: '/library/templates' }) },
    { key: 'connections', group: 'Go to', title: 'Connections', keywords: ['accounts', 'services'], icon: <PuzzleIcon />, onSelect: () => void navigate({ to: '/connections' }) },
    // In the settings, as they list them.
    ...apps.map(({ id, title, icon }): SearchEntry => ({
      key: `app:${id}`,
      group: 'Go to',
      title,
      detail: 'Settings',
      keywords: ['settings'],
      icon: icon ? <MaskIcon src={icon.url} fallback={<AppWindowIcon />} /> : <AppWindowIcon />,
      onSelect: () => openApp(id),
    })),
    ...(admin ? adminSectionEntries(feedbackShown, openAdminSection) : []),
  ]
  // Most recently active first, as the provider keeps them: those the user is in, as the sidebar lists them.
  const listed: SearchEntry[] = workspaces.status === 'ready'
    ? joinedWorkspaces(workspaces.workspaces).map(({ id, title, lastActive }) => ({
        key: `workspace:${id}`,
        group: 'Workspaces',
        title: title || 'Untitled workspace',
        detail: formatActivity(lastActive),
        // Drawn as the sidebar draws it, with the look it was given.
        icon: <WorkspaceIcon label={workspaceLabel(title)} {...looks[id]} small />,
        onSelect: () => void navigate({ to: '/workspace/$workspaceId', params: { workspaceId: id } }),
      }))
    : []

  // Where the user is, in a workspace's chat or on its page: what is done there is added to what is
  // found everywhere, and comes first among equals. Each only where the viewer may.
  const here: SuggestedContext | undefined = context && (() => {
    const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === context.workspaceId) : undefined
    // Until the workspace is in the list, a chat is one the viewer builds in, and its page is not asked.
    const mayBuild = workspace ? workspace.role !== 'use' : context.kind === 'chat'
    const mayInvite = workspace !== undefined && shareStanding(workspace, user).canShare
    return {
      kind: context.kind,
      ...workspaceActionEntries({
        workspaceTitle: workspace?.title || undefined,
        onNewChat: mayBuild ? context.onNewChat : undefined,
        onInvite: context.kind === 'workspace' && mayInvite ? context.onInvite : undefined,
      }),
    }
  })()

  return (
    <SearchDialog
      open={open}
      onOpenChange={onOpenChange}
      entries={[...(here ? [here.newChat, here.invite].filter((entry) => entry !== undefined) : []), newChatPage, ...startAs, ...mainPages, settingsPage, ...morePages, ...listed, ...made, ...startFrom, ...settings.entries, ...connect]}
      suggested={suggestedEntries({
        workspaces: listed,
        pages: mainPages,
        newChat: startsChat ? undefined : newChatPage,
        model: settings.suggested.model,
        settings: [...settings.suggested.settings, settingsPage],
        context: here,
      })}
      reading={open && (library.status === 'loading' || templates.state.status === 'loading')}
      placeholder="Search workspaces, library, blueprints, pages and settings"
    />
  )
}
