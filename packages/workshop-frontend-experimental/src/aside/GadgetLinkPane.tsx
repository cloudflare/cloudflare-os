import { useEffect, useEffectEvent } from 'react'
import type { GadgetSummary } from '@gadgets/workshop-shared/api'
import { AlertCircleIcon } from '@/components/icons'
import { PaneNotice } from '@/blocks/PaneNotice'
import { SidePane } from '@/blocks/SidePane'
import { AsidePane } from './AsidePane'
import { formatAsideRef, type AsideItem, type GadgetLink } from './asideItems'
import { useGadgetLink } from './useGadgetLink'
import type { SpotAddress } from './useGadgetFocus'

export type GadgetLinkPaneProps = {
  link: GadgetLink
  /** An address for the page, to copy. */
  address?: string
  spot?: SpotAddress
  fullScreen?: boolean
  onFullScreenChange: (on: boolean) => void
  narrow?: boolean
  /** On a narrow screen, away from it. */
  onBack?: () => void
  /** The link is to a gadget of the viewer's own: its own page is where they go instead. */
  onOwned: (gadget: GadgetSummary) => void
}

/**
 * A link to one gadget, as its page (`/gadget/<workspaceId>-<urlId>`): that gadget alone, opened
 * through its link (`openGadget`), which nothing else of its workspace is, so that whatever else
 * of it the viewer holds, a gadget shared with them opens however much the rest of the workspace
 * would ask of them. Shown as an app to use (`AsidePane`, given the output's `urlId`), with none of
 * what would open the whole workspace. The owner, whom the link gives the whole workspace, is
 * sent to the gadget's own page (`onOwned`). A gadget the session does not list, as the viewer's
 * access does not include it or the link names none, can't be opened, and says so.
 */
export const GadgetLinkPane = ({ link, address, spot, fullScreen, onFullScreenChange, narrow, onBack, onOwned }: GadgetLinkPaneProps) => {
  const { state, retry } = useGadgetLink(link)
  const owned = useEffectEvent(onOwned)
  const ownGadget = state.status === 'owned' ? state.gadget : undefined
  useEffect(() => {
    if (ownGadget) owned(ownGadget)
  }, [ownGadget])

  if (state.status === 'shared') {
    const { gadget } = state
    const item: AsideItem = {
      key: formatAsideRef({ kind: 'output', workpieceId: gadget.id }),
      title: gadget.title || 'Untitled',
      kind: 'output',
      output: {
        workspaceId: link.workspaceId,
        workpieceId: gadget.id,
        type: 'gadget',
        format: gadget.output && { noun: gadget.output.noun, icon: gadget.output.icon },
        urlId: link.urlId,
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

  // Access granted later is found by trying again; a workspace that is gone stays gone.
  const tryAgain = { label: 'Try again', onClick: retry }
  const notice = state.status === 'missing'
    ? { title: 'Couldn’t open this app', description: 'It isn’t shared with you, or it was deleted. Ask whoever sent you the link to share it with you, then try again.', action: tryAgain }
    : state.status === 'failed'
      ? { title: 'Couldn’t open this app', description: state.message, action: state.reason === 'gone' ? undefined : tryAgain }
      : undefined
  return (
    <SidePane placement="page" narrow={narrow} onBack={onBack}>
      {notice ? <PaneNotice onTint icon={AlertCircleIcon} {...notice} /> : <PaneNotice title="Loading…" />}
    </SidePane>
  )
}
