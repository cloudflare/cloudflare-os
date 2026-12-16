import { useEffect, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'

type ConnectionCapabilities = {
  gadgetUi: boolean
  actionCard: boolean
}

export type ConnectionCapabilitySets = {
  /** Connections whose gatekeeper supplies a sidebar UI (`describe().hasGadgetUi`). */
  previews: ReadonlySet<number>
  /** Connections whose gatekeeper renders approval cards on demand (`describe().hasActionCard`). */
  actionCards: ReadonlySet<number>
  /** Connections whose `describe()` capability check has settled (or exhausted retries). */
  settled: ReadonlySet<number>
}

// Each connection is asked once for as long as the app runs, by whichever API reaches it:
// describing a resource can cost its gatekeeper calls to its service. A refusal is asked again,
// after each of these waits (ms) and then no more: its service may only have been slow or away.
const asked = new Map<string, Promise<ConnectionCapabilities>>()
const ASK_AGAIN = [2_000, 8_000, 30_000]

const NONE: ReadonlySet<number> = new Set()
const EMPTY: ConnectionCapabilitySets = { previews: NONE, actionCards: NONE, settled: NONE }

/**
 * Reads both `hasGadgetUi` and `hasActionCard` from a single cached `gatekeeper.describe()` call
 * per connection among `gatekeeperIds`.
 */
export const useConnectionCapabilities = (
  workspaceId: string | undefined,
  gatekeeperIds: readonly number[],
): ConnectionCapabilitySets => {
  const { api, reconnecting } = useApi()
  const [offered, setOffered] = useState<{
    workspaceId?: string
    previews: ReadonlySet<number>
    actionCards: ReadonlySet<number>
    settled: ReadonlySet<number>
  }>({
    previews: NONE,
    actionCards: NONE,
    settled: NONE,
  })
  const wanted = gatekeeperIds.join()
  // How often those wanted have been asked again after one of them refused.
  const [again, setAgain] = useState({ of: wanted, times: 0 })
  const times = again.of === wanted ? again.times : 0
  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` asks.
    if (workspaceId === undefined || wanted === '' || reconnecting) return
    let current = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const ids = wanted.split(',').map(Number)
    for (const id of ids) {
      const key = `${workspaceId}/${id}`
      let answer = asked.get(key)
      if (!answer) {
        const overseer = api.openWorkspace(workspaceId)
        const gatekeeper = overseer.getGatekeeperById(id)
        answer = Promise.resolve(gatekeeper.describe())
          .then(({ hasGadgetUi, hasActionCard }) => ({
            gadgetUi: hasGadgetUi === true,
            actionCard: hasActionCard === true,
          }))
          .finally(() => {
            gatekeeper[Symbol.dispose]()
            overseer[Symbol.dispose]()
          })
        asked.set(key, answer)
        answer.catch(() => asked.delete(key))
      }
      answer.then(({ gadgetUi, actionCard }) => {
        if (!current) return
        setOffered((was) => {
          const sameWs = was.workspaceId === workspaceId
          const hasPreview = sameWs && was.previews.has(id)
          const hasCard = sameWs && was.actionCards.has(id)
          const isSettled = sameWs && was.settled.has(id)
          if ((!gadgetUi || hasPreview) && (!actionCard || hasCard) && isSettled) return was
          return {
            workspaceId,
            previews: gadgetUi && !hasPreview ? new Set([...(sameWs ? was.previews : []), id]) : (sameWs ? was.previews : NONE),
            actionCards: actionCard && !hasCard ? new Set([...(sameWs ? was.actionCards : []), id]) : (sameWs ? was.actionCards : NONE),
            settled: isSettled ? was.settled : new Set([...(sameWs ? was.settled : []), id]),
          }
        })
      }, () => {
        if (!current) return
        if (times >= ASK_AGAIN.length) {
          // Retries exhausted: mark settled so later connections in the same turn are not blocked forever.
          setOffered((was) => {
            const sameWs = was.workspaceId === workspaceId
            if (sameWs && was.settled.has(id)) return was
            return {
              workspaceId,
              previews: sameWs ? was.previews : NONE,
              actionCards: sameWs ? was.actionCards : NONE,
              settled: new Set([...(sameWs ? was.settled : []), id]),
            }
          })
          return
        }
        if (retry !== undefined) return
        retry = setTimeout(() => setAgain({ of: wanted, times: times + 1 }), ASK_AGAIN[times])
      })
    }
    return () => {
      current = false
      clearTimeout(retry)
    }
  }, [api, reconnecting, workspaceId, wanted, times])
  return offered.workspaceId === workspaceId
    ? { previews: offered.previews, actionCards: offered.actionCards, settled: offered.settled }
    : EMPTY
}

/**
 * The connections among `gatekeeperIds` of the workspace whose gatekeepers draw what they reach
 * (`describe().hasGadgetUi`), as far as they have answered: a connection that has not is not
 * among them yet.
 */
export const useConnectionPreviews = (workspaceId: string | undefined, gatekeeperIds: readonly number[]): ReadonlySet<number> =>
  useConnectionCapabilities(workspaceId, gatekeeperIds).previews
