import { useEffect, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'

// Each connection is asked once for as long as the app runs, by whichever API reaches it:
// describing a resource can cost its gatekeeper calls to its service. A refusal is asked again,
// after each of these waits (ms) and then no more: its service may only have been slow or away.
const asked = new Map<string, Promise<boolean>>()
const ASK_AGAIN = [2_000, 8_000, 30_000]

/**
 * The connections among `gatekeeperIds` of the workspace whose gatekeepers draw what they reach
 * (`describe().hasGadgetUi`), as far as they have answered: a connection that has not is not
 * among them yet.
 */
export const useConnectionPreviews = (workspaceId: string | undefined, gatekeeperIds: readonly number[]): ReadonlySet<number> => {
  const { api, reconnecting } = useApi()
  const [offered, setOffered] = useState<{ workspaceId?: string; ids: ReadonlySet<number> }>({ ids: new Set() })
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
        answer = Promise.resolve(gatekeeper.describe()).then(({ hasGadgetUi }) => hasGadgetUi === true).finally(() => {
          gatekeeper[Symbol.dispose]()
          overseer[Symbol.dispose]()
        })
        asked.set(key, answer)
        answer.catch(() => asked.delete(key))
      }
      answer.then((draws) => {
        if (!current || !draws) return
        setOffered((was) => was.workspaceId === workspaceId && was.ids.has(id) ? was : { workspaceId, ids: new Set([...(was.workspaceId === workspaceId ? was.ids : []), id]) })
      }, () => {
        if (!current || retry !== undefined || times >= ASK_AGAIN.length) return
        retry = setTimeout(() => setAgain({ of: wanted, times: times + 1 }), ASK_AGAIN[times])
      })
    }
    return () => {
      current = false
      clearTimeout(retry)
    }
  }, [api, reconnecting, workspaceId, wanted, times])
  return offered.workspaceId === workspaceId ? offered.ids : NONE
}

const NONE: ReadonlySet<number> = new Set()
