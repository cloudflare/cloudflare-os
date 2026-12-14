import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useHandler } from '@/hooks/useHandler'
import { FocusAddress } from './FocusAddress'
import type { FocusKeeper } from './FocusRelay'
import { paneFocus, type ShownGadget } from './PaneFocus'

/**
 * The spot within what is shown that the address names (`?at=`), and the way to change it in
 * place, which is no step of the history.
 */
export type SpotAddress = { anchor: string | undefined; onChange: (anchor: string | undefined) => void }

/**
 * What is shown live whose pages say where the user is and are sent back there: a gadget
 * (`GadgetConnection`), or what a connection draws (`ConnectionPreview`).
 */
export type FocusSource = {
  keepFocus(keeper: FocusKeeper | undefined): void
  sendTo(anchor: string | undefined): void
}

// Where each gadget was left this visit, by its workspace and id: the address names no spot on a
// page come to some other way, such as another chat with the same gadget beside it, or the
// gadget's own page, and its page there starts where it was left all the same.
const leftAt = new Map<string, string>()

/**
 * Keeps where the user is in the gadget the pane shows (`GadgetHost.reportFocus`, `onNavigate`):
 * in the address, so that it is there again after a reload and from a link (`FocusAddress`), and
 * for the composer to offer a message as its focus (`paneFocus`). The gadget's page is sent to the
 * spot as it starts, and again whenever the address is set some other way, as by a sent message's
 * focus being opened. With no address given, the spot is kept for as long as the pane is there.
 */
export const useGadgetFocus = ({ connection, gadget, focusKey, defaultAnchor, spot, frame, narrow }: {
  /** The gadget or connection shown, live, and nothing for anything else. */
  connection: FocusSource | undefined
  /** What it is, as a message's focus names it: a connection by its own id, as a gadget is. */
  gadget: ShownGadget | undefined
  /** Tells apart what is shown of the same one, as the items of one folder are, each left where it was apart. */
  focusKey?: string
  /** Where its page starts with no spot named or left, as the one item of a connection drawn. */
  defaultAnchor?: string
  spot?: SpotAddress
  /** The frame its page is in, which the user going into is a sign of where they are. */
  frame: RefObject<HTMLIFrameElement | null>
  /** The pane is over the page rather than beside it, so that putting it away is the way to the composer. */
  narrow: boolean
}) => {
  const [own, setOwn] = useState<string>()
  const write = useHandler((anchor: string | undefined) => (spot ? spot.onChange(anchor) : setOwn(anchor)))
  // One address for each gadget shown: what waits to be written for one never lands on the next.
  const [held, setHeld] = useState<{ connection?: FocusSource; address?: FocusAddress }>({})
  const fresh = held.connection !== connection
  if (fresh) {
    setHeld({ connection, address: connection && new FocusAddress(write, spot?.anchor) })
    setOwn(undefined)
  }
  const address = fresh ? undefined : held.address
  const anchor = spot ? spot.anchor : fresh ? undefined : own
  const workspaceId = gadget?.workspaceId
  const gadgetId = gadget?.gadgetId
  const key = gadget && `${workspaceId}/${gadgetId}${focusKey === undefined ? '' : ` ${focusKey}`}`
  // Where the page shown last said the user is, while that stands.
  const reported = useRef<string>(undefined)
  // The connection whose pages were last listened to.
  const heard = useRef<FocusSource>(undefined)

  useEffect(() => {
    if (!connection || !address || key === undefined) return
    // The same gadget through another connection, as it is in another chat, is another version
    // of it: what the last one's page said is at the spot is not what this one has there, and a
    // page that never reports would leave it to be sent. The anchor stays, which this one is sent to.
    if (heard.current !== undefined && heard.current !== connection) paneFocus.reset()
    heard.current = connection
    connection.keepFocus({
      latestAnchor: () => address.latestAnchor() ?? leftAt.get(key) ?? defaultAnchor,
      onReport: (focus) => {
        reported.current = focus?.anchor
        if (focus) leftAt.set(key, focus.anchor)
        else leftAt.delete(key)
        address.report(focus?.anchor)
        paneFocus.report(focus)
      },
      onReset: () => {
        reported.current = undefined
        paneFocus.reset()
      },
    })
    return () => {
      connection.keepFocus(undefined)
      address.stop()
      reported.current = undefined
    }
  }, [connection, address, key, defaultAnchor])

  // The address set by anything but the page's own report is where the page is to go. One that
  // names no spot any more, as on another page come to with the gadget still running, is told
  // again where the gadget is.
  useEffect(() => {
    if (!address?.addressed(anchor)) return
    connection?.sendTo(anchor)
    if (anchor === undefined && reported.current !== undefined) address.report(reported.current)
  }, [connection, address, anchor])

  const title = gadget?.title
  const chatId = gadget?.chatId
  const icon = gadget?.icon
  const seedAnchor = gadget?.spot?.anchor
  const seedLabel = gadget?.spot?.label
  const picks = gadget?.picks
  useEffect(() => {
    const seed = seedAnchor === undefined || seedLabel === undefined ? undefined : { anchor: seedAnchor, label: seedLabel }
    paneFocus.show(workspaceId === undefined || gadgetId === undefined ? undefined : { workspaceId, gadgetId, title, chatId, icon, spot: seed, picks })
    paneFocus.addressed(anchor)
  }, [workspaceId, gadgetId, title, chatId, icon, seedAnchor, seedLabel, picks, anchor])

  const isNarrow = useRef(narrow)
  useLayoutEffect(() => {
    isNarrow.current = narrow
  }, [narrow])
  useEffect(() => () => paneFocus.leave(isNarrow.current), [])

  // The page hears of the user going into the gadget's frame, with a click or Tab, as its window
  // losing the focus to it. What the gadget reports cannot say so: it may report the same spot
  // again for reasons of its own.
  useEffect(() => {
    if (key === undefined) return
    const blurred = () => {
      // The frame is what has the focus only once the blur has been said.
      setTimeout(() => {
        if (frame.current && document.activeElement === frame.current) paneFocus.returned(true)
      })
    }
    window.addEventListener('blur', blurred)
    return () => window.removeEventListener('blur', blurred)
  }, [key, frame])
}
