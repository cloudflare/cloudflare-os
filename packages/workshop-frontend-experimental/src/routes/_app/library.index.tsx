import { createFileRoute, useLocation, useNavigate, useRouter } from '@tanstack/react-router'
import { outputPage, outputSettings } from '@/aside/asideItems'
import { LibraryPane } from '@/library/LibraryPane'
import { APPS_TAB, OUTPUTS_TAB } from '@/library/LibraryView'

/**
 * The library: everything the user's workspaces build and run — outputs (apps, docs, sheets,
 * slides) and automations. `?tab=` names the active tab and `?q=` starts searched for it.
 */
export const Route = createFileRoute('/_app/library/')({
  validateSearch: (search: Record<string, unknown>): { tab?: string; q?: string } => ({
    tab: typeof search.tab === 'string' && search.tab !== '' ? search.tab : undefined,
    q: typeof search.q === 'string' && search.q !== '' ? search.q : undefined,
  }),
  component: Library,
})

function Library() {
  const { tab, q } = Route.useSearch()
  const resetKey = useLocation({ select: (location) => String(location.state.resetLibrarySearch ?? '') })
  const navigate = useNavigate()
  const router = useRouter()
  return (
    <LibraryPane
      tab={tab}
      query={q}
      resetKey={resetKey}
      // In place, so that going back leaves the library rather than going through its tabs.
      onTabChange={(next) => navigate({ to: '/library', search: { tab: next, ...(q ? { q } : {}) }, state: true, replace: true })}
      onOpenOutput={(output, searchQuery) => navigate({
        ...outputPage(output),
        state: {
          fromLibrary: true,
          fromLibraryTab: tab ?? (output.output ? OUTPUTS_TAB : APPS_TAB),
          ...(searchQuery ? { fromLibraryQuery: searchQuery } : {}),
        },
      })}
      outputHref={(output) => router.buildLocation(outputPage(output)).href}
      onOpenWorkspace={({ workspaceId }) => navigate({ to: '/workspace/$workspaceId', params: { workspaceId } })}
      workspaceHref={({ workspaceId }) => router.buildLocation({ to: '/workspace/$workspaceId', params: { workspaceId } }).href}
      // Something is made by a chat started on the home page, which starts with the format asked for.
      onNew={(format) => navigate({ to: '/', search: { format: format?.id } })}
      onExplore={() => navigate({ to: '/library/templates' })}
      // A gadget's settings, a document's as well, whose way back is to the gadget itself.
      onOpenSettings={(output, pickingIcon) => navigate(outputSettings(output, pickingIcon))}
    />
  )
}
