import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircleIcon, SecurityCheckIcon, Unlink04Icon } from '@/components/icons'
import { getAccessConfirmationErrorCode, getOpenWorkspaceErrorCode, isUrlId, OPEN_WORKSPACE_ERROR_CODES } from '@gadgets/workshop-shared/api'
import { gadgetLinkOfPath } from '@/aside/asideItems'
import { PaneNotice } from '@/blocks/PaneNotice'
import { useAskAccessAgain } from '@/connections/ObserverAccessProvider'
import { useApi } from '@/rpc/ApiContext'
import { shareKeyOf, workspaceOfPath } from './sharingRules'
import { rememberWorkspaceUrlId } from './workspaceUrlIds'

// What the page the link is to opens: one gadget alone, by its link id, or a workspace, by what
// the address names it by, its id or its url id.
type SharedLink = { key: string } & ({ gadget: string } | { workspace: string })

const TOO_NEW = 'The link may be too new to work yet, or what it shares was deleted. If it was only just sent to you, try again in a moment.'

type Opening =
  | { status: 'opening' }
  // The link lets no one in: turned off, unknown, or refused by the workspace (`because`).
  | { status: 'dead'; because?: string }
  | { status: 'unconfirmed' }
  // The server could not be asked, or found nothing at the address (`unfound`), which one only
  // just made may for a moment: the key is kept, to try again.
  | { status: 'failed'; message: string; unfound?: true }
  | { status: 'done' }

const DEAD_LINK = 'It may have been turned off. Ask whoever sent it to share it with you instead.'

// The fragment goes, so the key is not kept in the history, copied on, or tried again on reload.
const forgetKey = () => {
  const { pathname, search } = window.location
  window.history.replaceState(window.history.state, '', `${pathname}${search}`)
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Lets the viewer in through a shared link (`#share=<key>` on a gadget's page) before anything on
 * the page asks for what it gives: until the server has taken the key, nothing beneath is shown,
 * so nothing is refused for want of it. Opened without a key, it is not there at all.
 *
 * The key goes with the one call that opens the workspace (`openWorkspace`, by its id or its url
 * id, whichever the address names it by: which workspace a url id is of is remembered from what
 * that says, `rememberWorkspaceUrlId`, so that the page does not open it again to ask), or, on a
 * link page, the gadget it links to alone (`openGadget`, which opens nothing else of the
 * workspace), which takes it before anything else, and is forgotten once the server has said what
 * it did. A link that lets no one in says so: the workspace refuses links (`shareLinksDisabled`,
 * with why), or the viewer is refused the workspace even with the key, which an unknown or
 * turned-off one comes to. A confirmation declined (`ACCESS_CONFIRMATION_ERROR_CODES`) is asked
 * only of someone the key has let in, so it is said as that, with the access kept and asked for
 * again as the page opens. Any other failure keeps the key, to try again: an address that finds
 * nothing (`workspaceNotFound`) too, as one only just made does for a moment.
 */
export const ShareLinkGate = ({ children }: { children: ReactNode }) => {
  const { api, reconnecting } = useApi()
  const askAgain = useAskAccessAgain()
  // Read once, as the page opened.
  const [link] = useState((): SharedLink | undefined => {
    const key = shareKeyOf(window.location.hash)
    if (key === undefined) return undefined
    const gadget = gadgetLinkOfPath(window.location.pathname)
    if (gadget !== undefined) return { key, gadget }
    const workspace = workspaceOfPath(window.location.pathname)
    return workspace !== undefined ? { key, workspace } : undefined
  })
  const [state, setState] = useState<Opening>(link ? { status: 'opening' } : { status: 'done' })

  useEffect(() => {
    if (!link || reconnecting || state.status !== 'opening') return
    let cancelled = false
    const workspace = 'gadget' in link ? api.openGadget(link.gadget, link.key) : api.openWorkspace(link.workspace, link.key)
    workspace.getMetadata().then(
      ({ id }) => {
        if ('workspace' in link && isUrlId(link.workspace)) rememberWorkspaceUrlId(id, link.workspace)
        if (cancelled) return
        forgetKey()
        setState({ status: 'done' })
      },
      (error: unknown) => {
        if (cancelled) return
        const refused = getOpenWorkspaceErrorCode(error)
        if (getAccessConfirmationErrorCode(error)) {
          forgetKey()
          setState({ status: 'unconfirmed' })
        } else if (refused === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound && ('gadget' in link || isUrlId(link.workspace))) {
          // What a url id names is looked up, which may yet find one just made: not said to be dead.
          setState({ status: 'failed', message: TOO_NEW, unfound: true })
        } else if (refused) {
          // Trying the key again would be refused again.
          forgetKey()
          setState({ status: 'dead', because: refused === OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled ? messageOf(error) : undefined })
        } else {
          setState({ status: 'failed', message: messageOf(error) })
        }
      },
    ).finally(() => workspace[Symbol.dispose]())
    return () => {
      cancelled = true
    }
  }, [api, reconnecting, link, state.status])

  if (state.status === 'done') return children
  if (state.status === 'opening') return <div className="flex h-dvh"><PaneNotice title="Opening the shared link…" /></div>
  if (state.status === 'dead') return <BrokenShareLink because={state.because} onContinue={() => setState({ status: 'done' })} />
  const notice = state.status === 'unconfirmed'
    ? {
        icon: SecurityCheckIcon,
        title: 'You didn’t confirm your access',
        description: 'The link let you in. To open what it shares, choose which of your accounts it reads through.',
        action: { label: 'Confirm access', onClick: () => {
          // The page opens it, asking again; cancelling there is the page's to say.
          askAgain()
          setState({ status: 'done' })
        } },
      }
    : {
        icon: AlertCircleIcon,
        title: 'Couldn’t open the shared link',
        description: state.message,
        action: { label: 'Try again', onClick: () => setState({ status: 'opening' }) },
        // Where there may be nothing to find, the page says so itself, without the key.
        otherAction: state.unfound ? { label: 'Continue without it', onClick: () => {
          forgetKey()
          setState({ status: 'done' })
        } } : undefined,
      }
  return <div className="flex h-dvh"><PaneNotice {...notice} /></div>
}

/**
 * A shared link the server would not take, in place of the page, with why where the workspace said
 * (`because`): `onContinue` goes on to the page without it.
 */
export const BrokenShareLink = ({ because, onContinue }: { because?: string; onContinue: () => void }) => (
  <div className="flex h-dvh">
    <PaneNotice
      icon={Unlink04Icon}
      title="This link doesn’t work any more"
      description={because ?? DEAD_LINK}
      action={{ label: 'Continue', onClick: onContinue }}
    />
  </div>
)
