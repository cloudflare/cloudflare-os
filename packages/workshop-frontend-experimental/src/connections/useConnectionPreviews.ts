import { useEffect, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'

// Each connection is asked once for as long as the app runs, by whichever API reaches it:
// describing a resource can cost its gatekeeper calls to its service. A refusal is asked again.
const asked = new Map<string, Promise<boolean>>()

/**
 * The connections among `gatekeeperIds` of the workspace whose gatekeepers draw what they reach
 * (`describe().hasGadgetUi`), as far as they have answered: a connection that has not is not
 * among them yet.
 */
export const useConnectionPreviews = (workspaceId: string | undefined, gatekeeperIds: readonly number[]): ReadonlySet<number> => {
  const { api } = useApi()
  const [offered, setOffered] = useState<{ workspaceId?: string; ids: ReadonlySet<number> }>({ ids: new Set() })
  const wanted = gatekeeperIds.join()
  useEffect(() => {
    if (workspaceId === undefined || wanted === '') return
    let current = true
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
      }, () => {})
    }
    return () => {
      current = false
    }
  }, [api, workspaceId, wanted])
  return offered.workspaceId === workspaceId ? offered.ids : NONE
}

const NONE: ReadonlySet<number> = new Set()
