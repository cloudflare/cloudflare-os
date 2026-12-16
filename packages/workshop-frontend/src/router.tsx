import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { routeTree } from './routeTree.gen'

export function createRouter() {
  return createTanStackRouter({
    routeTree,
    // The workspace is a full-height app whose panes swap their scrollers in place as the user
    // navigates (the chat list and a chat thread, for one). The router keys element positions by
    // DOM path, so it would hand one scroller's position to whichever replaced it; the workspace
    // manages its own scroll positions instead.
    scrollRestoration: ({ location }) => !location.pathname.startsWith('/workspace/'),
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0,
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createRouter>
  }

  interface HistoryState {
    // On a phone, the gadget that the chat this entry shows was opened over. The pane's
    // visibility isn't in the URL, so this is how Back from the chat knows to reopen the gadget
    // (see GadgetEditor).
    // `openedAt` tells apart two opens of the same chat over the same gadget, which TanStack
    // would otherwise take for one location and not push again.
    gadgetUnderChat?: { gadgetId: number; openedAt: number }
  }
}
