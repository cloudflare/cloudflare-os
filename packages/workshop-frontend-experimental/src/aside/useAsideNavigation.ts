import { useMemo, useRef, useState } from 'react'
import { useLocation, useRouter } from '@tanstack/react-router'
import { isNarrowScreen } from '@gadgets/ui'
import { writeLayoutPrefs } from '@/prefs/layoutPrefs'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { usePreferences } from '@/prefs/UserPreferencesContext'
import { carriedOpen, parseAsideRef, spotFor, validateAsideParam, validateSpotParam } from './asideItems'
import { asideAway, lastShown, rememberAway, rememberShown } from './lastShown'
import { setNarrowLibrary } from './libraryOut'
import { paneFocus } from './PaneFocus'
import type { SpotAddress } from './useGadgetFocus'

/** A chat, by where it is. */
export type ChatRef = { workspaceId: string; chatId: number }

/** A page that things are shown beside, by where it is: a chat, or with no chat, its workspace's own page. */
export type BesideRef = { workspaceId: string; chatId?: number }

// The page a route's parameters name, where it is one that things are shown beside.
const pageOf = (params: Record<string, unknown> | undefined): BesideRef | undefined =>
  typeof params?.workspaceId === 'string' ? { workspaceId: params.workspaceId, chatId: typeof params.chatId === 'number' ? params.chatId : undefined } : undefined

/**
 * What to show beside a chat that is being gone to with nothing named: as it was left, what was
 * last shown beside it, unless the aside was put away there (`asideAway`). A link that names
 * something shows that instead. Nothing on a narrow screen, where the aside would cover the chat
 * that was asked for.
 */
export const asideFor = (preferences: UserPreferences, { workspaceId, chatId }: BesideRef): string | undefined =>
  isNarrowScreen() || asideAway(workspaceId, chatId) ? undefined : lastShown(preferences.getSnapshot(), workspaceId, chatId)

/**
 * What to show beside a page of a workspace being gone to, a chat or the workspace's own, from
 * another page where `open` is shown: the page as it was left (`asideFor`), shown beside or put
 * away; where nothing was ever shown there, what is shown now, when it is the workspace's to show
 * (`carryAside`), so that it stays in sight from one chat to the next. Nothing on a narrow
 * screen, as with `asideFor`.
 */
export const asideGoingTo = (preferences: UserPreferences, open: unknown, to: BesideRef): string | undefined =>
  isNarrowScreen() || asideAway(to.workspaceId, to.chatId) || lastShown(preferences.getSnapshot(), to.workspaceId, to.chatId) !== undefined
    ? asideFor(preferences, to)
    : carryAside(preferences, open, to)

/**
 * What to show beside `to`, a page of a workspace being gone to from another of its pages, where
 * `open` is shown: the same, when it is the workspace's to show (`carriedOpen`), so that it stays
 * in sight from one chat to the next. It is then what was last shown beside `to`.
 */
export const carryAside = (preferences: UserPreferences, open: unknown, to: BesideRef): string | undefined => {
  const carried = carriedOpen(open)
  if (carried !== undefined) rememberShown(preferences, to.workspaceId, to.chatId, carried)
  return carried
}

/**
 * The ways to show something beside a page, a chat's or a workspace's, and to put the aside away,
 * which are history: the URL names what is shown (`?open=`). Showing something with the aside away
 * is a step of its own, so Back puts it away again; showing another in its place, or putting it
 * away, is not. Each function is stable.
 */
export const useAsideNavigation = () => {
  const router = useRouter()
  // Each connection has its own, read when a function is called.
  const current = usePreferences()
  const preferences = useRef(current)
  preferences.current = current
  const [actions] = useState(() => ({
    /**
     * Shows `open` (an `AsideRef`, written out) beside the page this is on: `beside`, unless it is
     * a chat still to be made. At the spot `at` within it, where it is a gadget asked for at one;
     * otherwise where it is, when it is shown already.
     */
    show: (open: string, beside?: BesideRef, at?: string) => {
      const { location } = router.state
      // On a narrow screen, it takes the place of the list as the aside, which is put away with it.
      setNarrowLibrary(undefined)
      // Read as the URL has it: an output's ref comes back a number.
      const showing = parseAsideRef(location.search.open) !== undefined
      if (beside) {
        rememberShown(preferences.current, beside.workspaceId, beside.chatId, open)
        rememberAway(beside.workspaceId, beside.chatId, false)
      }
      // Choosing to show what is shown already is coming back to it, which its composer is told.
      if (validateAsideParam(location.search.open) === open) paneFocus.returned()
      void router.navigate({
        to: '.',
        search: (previous: Record<string, unknown>) => ({ ...previous, open, at: spotFor(previous, open, at) }),
        replace: showing,
        // In the place of what is shown, as big as that is: full screen stays. Only as the step that
        // went to it for the same one, so that leaving it keeps another, rather than going back.
        hash: showing && location.hash !== '' ? location.hash : undefined,
        state: {
          chatTitle: location.state.chatTitle,
          asideOpenedHere: showing ? location.state.asideOpenedHere : true,
          fullScreenHere: showing && validateAsideParam(location.search.open) === open ? location.state.fullScreenHere : undefined,
        },
      })
    },
    /**
     * Shows the list of what the page's workspace has: along the window's far edge
     * (`LibrarySidebar`), from now on, on this device, whenever nothing is shown beside the page;
     * on a narrow screen, where it covers the page as the aside (`AsideLibrary`), only over this
     * one until it is put away.
     */
    showLibrary: () => {
      if (isNarrowScreen()) setNarrowLibrary(router.state.location.pathname)
      else writeLayoutPrefs({ libraryOpen: true })
    },
    /** Puts the list of what the page's workspace has away, on this device, until it is shown again. */
    hideLibrary: () => {
      setNarrowLibrary(undefined)
      writeLayoutPrefs({ libraryOpen: false })
    },
    /** Puts the aside away: back, when showing it was the last step. */
    hide: () => {
      const { location } = router.state
      // On a narrow screen, the list as the aside goes with it.
      setNarrowLibrary(undefined)
      // Put away on this page, which is as it was left when it is gone back to (`asideFor`): what
      // was shown, not the list alone.
      const page = location.search.open !== undefined ? pageOf(router.state.matches.at(-1)?.params) : undefined
      if (page) rememberAway(page.workspaceId, page.chatId, true)
      if (location.state.asideOpenedHere) return router.history.back()
      void router.navigate({
        to: '.',
        search: (previous: Record<string, unknown>) => ({ ...previous, open: undefined, at: undefined }),
        replace: true,
        state: { chatTitle: location.state.chatTitle },
      })
    },
  }))
  return actions
}

/**
 * The spot the address names within the gadget shown (`?at=`), and the way to change it, which is
 * in place and no step of the history: a gadget's page reports where the user is as they move
 * about in it.
 */
export const useSpotAddress = (): SpotAddress => {
  const router = useRouter()
  const anchor = useLocation({ select: (location) => validateSpotParam(location.search.at) })
  const [onChange] = useState(() => (at: string | undefined) => {
    // In place: full screen (`#fullscreen`) and where the page was opened from stay as they were.
    void router.navigate({ to: '.', search: (previous: Record<string, unknown>) => ({ ...previous, at }), hash: true, replace: true, state: true })
  })
  return useMemo(() => ({ anchor, onChange }), [anchor, onChange])
}
