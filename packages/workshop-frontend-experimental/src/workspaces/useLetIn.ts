import { useState } from 'react'

/** A workspace the viewer was let in to by opening it by its url id, and that url id. */
export type LetIn = { urlId: string; workspaceId: string }

/**
 * Which workspace the viewer was let in to by opening it by its url id (`WorkspaceUrlIdPage`), for
 * as long as that visit lasts: while the page shown is still that workspace's (`addressed`, as
 * its route reads it), by its id or by the url id it was opened by. Leaving it forgets it, so that
 * coming back, as by Back, opens it by its url id again, which is the only way its link lets
 * anyone in: meanwhile the link may have been turned off, taking them out, and on again.
 */
export const useLetIn = (addressed: string | undefined) => {
  const [letIn, setLetIn] = useState<LetIn>()
  const visiting = letIn !== undefined && (addressed === letIn.workspaceId || addressed === letIn.urlId)
  // Forgotten as the page leaves it, while rendering the page it left for, rather than after.
  if (letIn !== undefined && !visiting) setLetIn(undefined)
  return [visiting ? letIn.workspaceId : undefined, setLetIn] as const
}
