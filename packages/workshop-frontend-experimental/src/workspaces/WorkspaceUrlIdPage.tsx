import { useEffect } from 'react'
import { useRouter } from '@tanstack/react-router'
import { AlertCircleIcon, SecurityCheckIcon } from '@/components/icons'
import { PaneNotice } from '@/blocks/PaneNotice'
import { useAskAccessAgain } from '@/connections/ObserverAccessProvider'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import type { LetIn } from './useLetIn'
import { openByWorkspaceId } from './workspaceAddress'
import { useWorkspaceUrlId } from './useWorkspaceUrlId'

/**
 * In the place of a workspace's page whose address names it by a url id this browser is yet to
 * learn (`/workspace/<urlId>/…`, as a link followed for the first time has it): nothing of the
 * page is shown, as everything in it is kept by the workspace's id, until the server has said
 * which workspace it is (`useWorkspaceUrlId`), when the page is gone to as that workspace's, in
 * place (`openByWorkspaceId`). An address that finds nothing says so, with Try again, as one only
 * just made finds nothing for a moment; so does a workspace that does not let the viewer in, as
 * they may be let in meanwhile.
 *
 * Also in the place of a page of a workspace this browser knows the url id of (`known`), but
 * which the viewer does not build in: it is opened by its url id all the same, as its link lets
 * in only whoever opens it so, and the page is already at its address. `onFound` is told the
 * workspace, and the url id it was opened by, once it has let the viewer in, so that its pages
 * are shown without asking again for as long as the visit lasts (`useLetIn`).
 */
export const WorkspaceUrlIdPage = ({ urlId, known = false, onFound }: { urlId: string; known?: boolean; onFound: (letIn: LetIn) => void }) => {
  const { state, retry } = useWorkspaceUrlId(urlId, known)
  const router = useRouter()
  const askAgain = useAskAccessAgain()
  useDocumentTitle('Workspace')
  const found = state.status === 'found' ? state.workspaceId : undefined
  useEffect(() => {
    if (found === undefined) return
    onFound({ urlId, workspaceId: found })
    if (!known) void openByWorkspaceId(router, urlId, found)
  }, [router, urlId, found, known, onFound])

  if (state.status !== 'failed') return <PaneNotice title="Loading…" />
  if (state.reason === 'unconfirmed') {
    return (
      <PaneNotice
        icon={SecurityCheckIcon}
        title="You didn’t confirm your access"
        description="To open this workspace, choose which of your accounts it reads through."
        action={{ label: 'Confirm access', onClick: () => {
          askAgain()
          retry()
        } }}
      />
    )
  }
  const description = state.reason === 'gone'
    ? 'There’s no workspace at this address, or it was deleted. One only just made can take a moment to be found: try again shortly.'
    : state.reason === 'refused' ? 'You don’t have access to this workspace.' : state.message
  return <PaneNotice icon={AlertCircleIcon} title="Couldn’t open this workspace" description={description} action={{ label: 'Try again', onClick: retry }} />
}
