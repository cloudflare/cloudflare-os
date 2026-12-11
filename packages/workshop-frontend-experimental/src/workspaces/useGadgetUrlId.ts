import { useEffect, useState } from 'react'
import { findGadget } from '@/aside/gadgetLink'
import { useApi } from '@/rpc/ApiContext'

export type GadgetUrlIdState = { status: 'loading' } | { status: 'ready'; urlId: string } | { status: 'failed'; message: string }

const LOADING: GadgetUrlIdState = { status: 'loading' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The link id (`GadgetSummary.urlId`) of `gadget`, of the workspace `workspaceId`, which a link
 * to it names it by: the one given where the caller has it, as a gadget's pane does, else read
 * from the workspace's listing once it is needed (`open`), and kept (`retry` reads it again after
 * a failure).
 */
export const useGadgetUrlId = (workspaceId: string, gadget: { id: number; urlId?: string } | undefined, open: boolean) => {
  const { api, reconnecting } = useApi()
  const [attempt, setAttempt] = useState(0)
  const key = gadget && gadget.urlId === undefined ? `${workspaceId}/${gadget.id}/${attempt}` : undefined
  const [read, setRead] = useState<{ key: string; state: GadgetUrlIdState }>()
  const gadgetId = gadget?.id
  const known = read !== undefined && read.key === key

  useEffect(() => {
    if (!open || known || key === undefined || gadgetId === undefined || reconnecting) return
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    findGadget(overseer, ({ id }) => id === gadgetId).then(
      (found) => {
        if (current) setRead({ key, state: found ? { status: 'ready', urlId: found.urlId } : { status: 'failed', message: 'It is no longer one of the workspace’s gadgets.' } })
      },
      (error: unknown) => {
        if (current) setRead({ key, state: { status: 'failed', message: messageOf(error) } })
      },
    ).finally(() => overseer[Symbol.dispose]())
    return () => {
      current = false
    }
  }, [api, reconnecting, open, known, key, workspaceId, gadgetId])

  const state: GadgetUrlIdState = gadget?.urlId !== undefined
    ? { status: 'ready', urlId: gadget.urlId }
    : known ? read.state : LOADING
  return { state, retry: () => setAttempt((was) => was + 1) }
}
