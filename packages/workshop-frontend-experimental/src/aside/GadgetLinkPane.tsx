import { useEffect } from 'react'
import { AlertCircleIcon } from '@/components/icons'
import { AskForAccess } from '@/workspaces/AskForAccess'
import { PaneNotice } from '@/blocks/PaneNotice'
import { SidePane } from '@/blocks/SidePane'
import { AsidePane } from './AsidePane'
import { formatAsideRef, type AsideItem } from './asideItems'
import { useGadgetLink } from './useGadgetLink'
import type { SpotAddress } from './useGadgetFocus'

export type GadgetLinkPaneProps = {
  /** The gadget's url id, which is all its link names it by (`gadgetLinkOfPath`). */
  urlId: string
  /** An address for the page, to copy. */
  address?: string
  spot?: SpotAddress
  fullScreen?: boolean
  onFullScreenChange: (on: boolean) => void
  narrow?: boolean
  /** On a narrow screen, away from it. */
  onBack?: () => void
}

/**
 * A link to one gadget, as its page (`/gadget/<urlId>`): that gadget alone, opened through its
 * link (`openGadget`), which nothing else of its workspace is, so that whatever else of it the
 * viewer holds, a gadget shared with them opens however much the rest of the workspace would ask
 * of them. The link says nothing of its workspace: the session it opens says which that is
 * (`useGadgetLink`). Shown as an app to use (`AsidePane`, given the output's `urlId`), with none
 * of what would open the whole workspace, to its owner too, who sees it as whoever they share it
 * with does. A gadget the session does not list, as the viewer's access does not include it or
 * the link names none, can't be opened, and offers to ask for access to it (`AskForAccess`); a
 * link that finds nothing, which one only just made may for a moment, says so. Each offers Try again.
 */
export const GadgetLinkPane = ({ urlId, address, spot, fullScreen, onFullScreenChange, narrow, onBack }: GadgetLinkPaneProps) => {
  const { state, retry } = useGadgetLink(urlId)
  // A link that opens nothing has no header to leave full screen by, as a bookmark of a gadget
  // since deleted has not: full screen is left for it, which gives back the sidebar to go elsewhere by.
  const failed = state.status === 'failed'
  useEffect(() => {
    if (failed && fullScreen) onFullScreenChange(false)
  }, [failed, fullScreen, onFullScreenChange])

  if (state.status === 'found') {
    const { workspaceId, gadget } = state
    const item: AsideItem = {
      key: formatAsideRef({ kind: 'output', workpieceId: gadget.id }),
      title: gadget.title || 'Untitled',
      kind: 'output',
      output: {
        workspaceId,
        workpieceId: gadget.id,
        type: 'gadget',
        format: gadget.output && { noun: gadget.output.noun, icon: gadget.output.icon },
        urlId,
      },
    }
    return (
      <AsidePane
        placement="page"
        item={item}
        spot={spot}
        link={address}
        fullScreen={fullScreen}
        onFullScreenChange={onFullScreenChange}
        narrow={narrow}
        onBack={onBack}
      />
    )
  }

  // Access granted later is found by trying again, and so is a link too new for the server to
  // have found yet, which it refuses as it does one whose app is gone.
  const content = state.status !== 'failed' ? <PaneNotice title="Loading…" />
    : state.refused ? <AskForAccess id={urlId} what="gadget" onTryAgain={retry} onTint />
    : <PaneNotice onTint icon={AlertCircleIcon} title="Couldn’t open this app" description={state.description} action={{ label: 'Try again', onClick: retry }} />
  return (
    <SidePane placement="page" narrow={narrow} onBack={onBack}>
      {content}
    </SidePane>
  )
}
