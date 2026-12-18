import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { GadgetSummary, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'
import { gatekeeperUnion, type RailGatekeeper } from './gatekeeperUnion'

/**
 * The gatekeepers the visible gadgets bind (`GadgetClient.listBindings(chatId)` over each), read
 * when the rail mounts and again whenever `version` changes. Null until the first read.
 */
export const useGatekeepers = ({ overseer, gadgets, chatId, isWorkpiece, version }: {
  overseer: RpcStub<Overseer>
  gadgets: readonly Pick<GadgetSummary, 'id' | 'title'>[]
  chatId: number | null
  isWorkpiece: (id: WorkpieceId) => boolean
  /**
   * Changes whenever a binding may have: with the gadgets listed, their commits, the chat's
   * proposed changes. The gadgets and `isWorkpiece` are read only when it does.
   */
  version: string
}): readonly RailGatekeeper[] | null => {
  // Tagged with the overseer and the chat, so another workspace's (or chat's provisional) answer is never shown.
  const [result, setResult] =
    useState<{ overseer: RpcStub<Overseer>; chatId: number | null; gatekeepers: RailGatekeeper[] } | null>(null)

  useEffect(() => {
    let cancelled = false
    const stubs = gadgets.map(gadget => overseer.getGadget(gadget.id))
    Promise.all(gadgets.map(async (gadget, index) => ({
      gadgetId: gadget.id,
      gadgetTitle: gadget.title,
      // A gadget whose bindings can't be read (deleted meanwhile) lists none.
      bindings: await stubs[index].listBindings(chatId ?? undefined).catch(() => []),
    }))).then(perGadget => {
      if (!cancelled) setResult({ overseer, chatId, gatekeepers: gatekeeperUnion(perGadget, isWorkpiece) })
    }, err => logRpcFailure('Failed to list gatekeepers:', err)).finally(() => {
      for (const stub of stubs) stub[Symbol.dispose]()
    })
    return () => { cancelled = true }
    // oxlint-disable-next-line exhaustive-deps -- see `version`.
  }, [overseer, chatId, version])

  // The last answer stays shown while a new one is read, so the card does not blink.
  return result?.overseer === overseer && result.chatId === chatId ? result.gatekeepers : null
}
