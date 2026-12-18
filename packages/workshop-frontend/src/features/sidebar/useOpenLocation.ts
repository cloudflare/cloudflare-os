import { useMemo } from 'react'
import { useRouterState } from '@tanstack/react-router'

/** What the routed page has open, as far as the sidebar highlights it. */
export type OpenLocation = {
  pathname: string
  /** The workspace page's workspace, when that page is open. */
  workspaceId: string | undefined
  chat: number | undefined
  /** A run shown over `chat`. */
  agent: number | undefined
  /** The selected gadget. */
  w: number | undefined
}

const WORKSPACE_PATH = /^\/workspace\/([^/]+)\/?$/

const intOf = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : undefined)

/**
 * The open page's path and workspace search params. Selected from the router as one string, so
 * the sidebar re-renders only when one of these changes, not on every router update.
 */
export const useOpenLocation = (): OpenLocation => {
  const key = useRouterState({
    select: (state) => {
      const search = state.location.search as Record<string, unknown>
      return JSON.stringify([state.location.pathname, intOf(search.chat), intOf(search.agent), intOf(search.w)])
    },
  })
  return useMemo(() => {
    const [pathname, chat, agent, w] = JSON.parse(key) as [string, number | null, number | null, number | null]
    const match = WORKSPACE_PATH.exec(pathname)
    return {
      pathname,
      workspaceId: match ? decodeURIComponent(match[1]) : undefined,
      chat: chat ?? undefined,
      agent: agent ?? undefined,
      w: w ?? undefined,
    }
  }, [key])
}
