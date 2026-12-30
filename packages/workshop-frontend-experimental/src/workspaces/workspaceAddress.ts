import type { AnyRouter } from '@tanstack/react-router'
import { workspaceAddressOf } from './workspaceUrlIds'

/**
 * Writes the address again where it names the workspace `workspaceId` by its id and this browser
 * knows its url id (`workspaceUrlIds`), so that it names it by that, which is the link people
 * copy: in place, with what it shows beside the page, where the user is in that, its fragment and
 * what the step in the history carries all as they were. The page stays as it is: its routes read
 * either as the workspace's id, so nothing on it is opened again. Nothing where the address names
 * no page of that workspace by its id, or its url id is yet to be learned.
 */
export const showWorkspaceUrlId = (router: AnyRouter, workspaceId: string) => {
  const [first, second] = router.latestLocation.pathname.split('/').filter(Boolean)
  if (first !== 'workspace' || second !== workspaceId || workspaceAddressOf(workspaceId) === workspaceId) return undefined
  return router.navigate({ to: '.', search: true, hash: true, state: true, replace: true, resetScroll: false })
}

/**
 * Goes, in place, to the page the address names by `urlId` as the workspace `workspaceId`'s, now
 * that the url id is known to be its: by the workspace's id, with the rest of the address as it
 * was. Not by the same address again: the router reads what a path names once for as long as the
 * path stays, so that would still be read as the url id nothing knew. By the id it is read
 * afresh, and from there the address is written by the url id again (`showWorkspaceUrlId`), which
 * is then read as the workspace's id too. Nothing where the address has since moved on. The url
 * id is found in the address as the router reads it, which an escape in its spelling doesn't
 * change.
 */
export const openByWorkspaceId = (router: AnyRouter, urlId: string, workspaceId: string) => {
  const { href } = router.latestLocation
  const named = /^\/workspace\/([^/?#]+)/.exec(href)
  if (!named) return undefined
  try {
    if (decodeURIComponent(named[1]) !== urlId) return undefined
  } catch {
    return undefined
  }
  return router.navigate({ href: `/workspace/${encodeURIComponent(workspaceId)}${href.slice(named[0].length)}`, state: true, replace: true, resetScroll: false })
}
