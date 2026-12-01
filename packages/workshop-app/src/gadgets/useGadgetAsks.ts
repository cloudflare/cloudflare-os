import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AsideOutput } from '@/aside/asideItems'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { isAskOf, type Ask } from './askGroups'
import { GadgetAsks, type GadgetAsksSnapshot } from './GadgetAsks'

const LOADING: GadgetAsksSnapshot = { status: 'loading' }
const noSubscription = () => () => {}
const loading = () => LOADING

/**
 * What a gadget shown waits on the viewer for (`GadgetAsks`), live while it is shown, for whoever
 * builds in its workspace; nothing for anyone else (`enabled`), or for an output that is not a
 * gadget. Shown from a chat that is in sight (`chatInSight`, beside it), what it asks from that
 * chat is the chat's to show, and left out here. Once the workspace has read restricted data
 * (`restricted`, as it is when each approval goes, and until it says: undefined), no more than one is
 * approved at once. A new
 * API, from a new connection, opens its workspace again, keeping what is shown meanwhile.
 */
export const useGadgetAsks = (output: AsideOutput | undefined, { enabled, chatInSight, restricted }: { enabled: boolean; chatInSight: boolean; restricted: boolean | undefined }) => {
  const { api } = useApi()
  const notice = useConnectionNotice()
  const latestApi = useRef(api)
  const latestRestricted = useRef(restricted)
  useLayoutEffect(() => {
    latestRestricted.current = restricted
  }, [restricted])
  const gadget = enabled && output?.type === 'gadget' ? output : undefined
  const workspaceId = gadget?.workspaceId
  const workpieceId = gadget?.workpieceId
  const chatId = gadget?.chatId
  const key = gadget && `${workspaceId}/${workpieceId}/${chatId}`
  const [current, setCurrent] = useState<{ key?: string; asks?: GadgetAsks }>({})
  if (current.key !== key) {
    // Making one is free; it opens the workspace only when started, in the effect below.
    const asks = gadget && new GadgetAsks(() => latestApi.current.openWorkspace(gadget.workspaceId), gadget.workpieceId, {
      chatId: gadget.chatId,
      connection: notice ?? undefined,
      restricted: () => latestRestricted.current !== false,
    })
    setCurrent({ key, asks })
  }
  const { asks } = current

  // One run for each gadget on each API: a new one of either lets the last go first. What it
  // shows stays meanwhile, as stopping keeps it.
  useEffect(() => {
    latestApi.current = api
    asks?.start()
    return () => asks?.stop()
  }, [api, asks])

  const snapshot = useSyncExternalStore(asks?.subscribe ?? noSubscription, asks?.getSnapshot ?? loading)
  const ready = snapshot.status === 'ready' ? snapshot : undefined
  const chat = chatInSight || chatId === undefined || !ready ? undefined : { chatId, targets: ready.targets }
  const asked: Ask[] = ready && workpieceId !== undefined
    ? ready.pending.filter((entry) => isAskOf(entry, { gadgetId: workpieceId, agents: ready.agents, chat }))
    : []

  return { asks, ready: ready !== undefined, asked, agents: ready?.agents ?? NO_AGENTS, vendors: ready?.vendors ?? NO_VENDORS }
}

const NO_AGENTS: ReadonlyMap<number, string | undefined> = new Map()
const NO_VENDORS: ReadonlyMap<number, string | undefined> = new Map()
