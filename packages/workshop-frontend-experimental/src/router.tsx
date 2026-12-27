import { createRouter as createTanStackRouter } from '@tanstack/react-router'
import { stringifyRoutedSearch } from './routedSearch'
import { routeTree } from './routeTree.gen'

export const createRouter = () =>
  createTanStackRouter({
    routeTree,
    scrollRestoration: true,
    defaultPreload: 'intent',
    stringifySearch: stringifyRoutedSearch,
  })

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createRouter>
  }
  interface HistoryState {
    /** The title of the chat being opened, when the page that opened it knew it. */
    chatTitle?: string
    /** This step showed the aside, so putting it away goes back (`useAsideNavigation`). */
    asideOpenedHere?: boolean
    /** This step went full screen (`#fullscreen`), so leaving it goes back rather than adding a step. */
    fullScreenHere?: boolean
    /**
     * This page was opened from the one before it: an output's, opened from beside a chat or a
     * workspace's page, or a chat's settings, from the chat. The way back to that goes back.
     */
    fromChat?: boolean
    /**
     * This item's page was opened from the Library page, which is then what it is in: going up
     * from it on a narrow screen goes there rather than to the item's workspace.
     */
    fromLibrary?: boolean
    /** Which Library tab opened this item, so narrow-screen Back returns to that tab. */
    fromLibraryTab?: string
    /** The Library search query active when opening this item, restored on narrow-screen Back. */
    fromLibraryQuery?: string
    /** Set by explicit navigation commands (such as ⌘K) so Library clears local search even on the same URL. */
    resetLibrarySearch?: number
    /**
     * This step opened the settings, from the user's own menu in the sidebar, so the settings'
     * way out leaves them by going back.
     */
    settingsOpenedHere?: boolean
    /**
     * How many steps further into the settings this is, each pushed (a report opened, the Audit
     * log narrowed to a workspace), so the settings' way out goes back past them all.
     */
    settingsSteps?: number
    /**
     * This step went into a part of the settings from the list of them, on a narrow screen, so
     * the way back to the list goes back.
     */
    settingsPartOpenedHere?: boolean
    /** How many steps were taken in that part since, so the way back to the list goes past them. */
    settingsPartSteps?: number
    /** This step opened a feedback report from its list, so the way back to the list goes back. */
    reportOpenedHere?: boolean
    /** This gadget's settings were opened from the gadget, so the way back to it goes back. */
    fromItem?: boolean
    /**
     * This gadget's settings were opened to change its icon, so what it can be drawn as starts
     * open: when it was asked, which tells one time from the last, so that asking again where the
     * settings are already shown opens it again.
     */
    pickingIcon?: number
    /**
     * The title of the gadget whose settings are being opened, when the page that opened them knew
     * it, or of the gadget a new chat is started beside, which greets the user by it.
     */
    gadgetTitle?: string
    /** What a new chat's composer starts with written in it, to be changed before it is sent, such as something to ask for picked from the Automations page. */
    draft?: string
  }
}
