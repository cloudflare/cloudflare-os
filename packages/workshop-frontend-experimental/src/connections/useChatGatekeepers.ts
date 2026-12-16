import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ChatGatekeeperInfo, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import type { ChatWorkspace } from '@/chat/ChatSession'
import { useChatSessions } from '@/chat/ChatSessionsContext'
import { useApi, type ApiSession } from '@/rpc/ApiContext'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import type { ConnectionService } from './agentAccess'
import { chatGatekeepersOf, isUnauthorized, servicesOf, undescribed, withDeadline, type ChatGatekeeper } from './chatGatekeepers'

type Api = ApiSession['api']

// Asked once for as long as the app runs, by whichever API reaches it: describing a resource can
// cost its gatekeeper calls to its service. Not an answer where it failed, which is asked again.
const described = new Map<string, Promise<boolean>>()
// The deployment's services, once per connection to the backend.
const vendorLists = new WeakMap<Api, Promise<GatekeeperVendorInfo[]>>()
// The listings under way, by the chat's connection to its workspace, chat and revision, so that
// everything that shows one chat's connections at once (the conversation, the library beside it)
// shares one, and a connection made again asks for its own.
const listing = new WeakMap<ChatWorkspace, Map<string, Promise<ChatGatekeeperInfo[]>>>()
// A listing, or a connection's describing, that failed is tried again after each of these waits
// (ms), and then not until the chat changes: its service may only have been slow or away.
const ASK_AGAIN = [2_000, 8_000, 30_000]
// Not a latency budget: past this, a reply is taken to be never coming, and its stubs let go.
const DEADLINE = 20_000

const NONE: readonly ChatGatekeeper[] = []
const NO_SERVICES: ReadonlyMap<string, ConnectionService> = new Map()
const noSubscription = () => () => {}

const vendorsOf = (api: Api) => {
  let vendors = vendorLists.get(api)
  if (!vendors) {
    vendors = Promise.resolve(api.listGatekeeperVendors())
    vendorLists.set(api, vendors)
    vendors.catch(() => vendorLists.delete(api))
  }
  return vendors
}

// Disposed by hand: `using` is not lowered for every browser this runs in. Each stub is let go as
// soon as its one call is answered, or given up on, and only then: a call given up on settles too.
const once = (release: () => void) => {
  let done = false
  return () => {
    if (!done) release()
    done = true
  }
}

// Through the chat's own connection to its workspace (`ChatSession.workspace`), which it disposes of.
const describe = (workspace: ChatWorkspace, workspaceId: string, gatekeeperId: number) => {
  const key = `${workspaceId}/${gatekeeperId}`
  let answer = described.get(key)
  if (!answer) {
    const gatekeeper = workspace.getGatekeeperById(gatekeeperId)
    const release = once(() => gatekeeper[Symbol.dispose]())
    answer = withDeadline(gatekeeper.describe(), DEADLINE, release).then(({ hasGadgetUi }) => hasGadgetUi === true).finally(release)
    described.set(key, answer)
    answer.catch(() => described.delete(key))
  }
  return answer
}

const list = (workspace: ChatWorkspace, chatId: number, key: string) => {
  const lists = listing.get(workspace) ?? new Map<string, Promise<ChatGatekeeperInfo[]>>()
  listing.set(workspace, lists)
  let found = lists.get(key)
  if (!found) {
    found = withDeadline(workspace.listChatGatekeepers(chatId), DEADLINE, () => {}).finally(() => lists.delete(key))
    lists.set(key, found)
  }
  return found
}

/**
 * The connections a chat's agent can see (`Overseer.listChatGatekeepers()`, see
 * `chatGatekeepersOf`), with what each draws, read through the chat's session once it is loaded,
 * which the caller holds (`useChatSession`, `useChatOutline`): undefined until they are listed, the
 * last listing meanwhile while they are listed again. They are shown as soon as they are listed; each service's
 * logo, and whether one recorded before the workspace kept that draws its whole (`describe()`),
 * join them as each is answered, so that no slow service holds back the rest. Nothing says when a
 * chat gains or loses one, so they are listed again whenever `revision` changes (see
 * `gatekeepersSeen`), on a new connection to the chat's workspace, and, where a listing or describing
 * failed, a few more times further apart, after which they are settled as not known to be there,
 * or to draw: none listed where none ever was, and one that never said taken not to draw. None for
 * a workspace the viewer may only use, which is refused them, and none for no chat.
 */
export const useChatGatekeepers = (workspaceId: string | undefined, chatId: number | undefined, revision = ''): readonly ChatGatekeeper[] | undefined => {
  const { api, reconnecting } = useApi()
  const workspaces = useWorkspaces()
  const sessions = useChatSessions()
  const usesOnly = workspaces.status === 'ready' && workspaces.workspaces.find(({ id }) => id === workspaceId)?.role === 'use'
  const at = workspaceId === undefined || chatId === undefined ? undefined : `${workspaceId}/${chatId}`
  const session = workspaceId === undefined || chatId === undefined ? undefined : sessions.get(workspaceId, chatId)
  const workspace = useSyncExternalStore(session?.subscribe ?? noSubscription, () => session?.workspace())
  const [listed, setListed] = useState<{ at: string; gatekeepers: readonly ChatGatekeeperInfo[] }>()
  const [services, setServices] = useState<{ api: Api; services: ReadonlyMap<string, ConnectionService> }>()
  // What each connection recorded before the workspace kept it said of whether it draws, by workspace and id.
  const [answers, setAnswers] = useState<ReadonlyMap<string, boolean>>(new Map())
  const wanted = `${at}/${revision}`
  const [again, setAgain] = useState({ of: wanted, times: 0 })
  const times = again.of === wanted ? again.times : 0
  const idle = reconnecting || usesOnly

  // Over a lost connection each could only fail; the session's next connection asks.
  useEffect(() => {
    if (idle || workspace === undefined || chatId === undefined || at === undefined) return
    let current = true
    let retry: ReturnType<typeof setTimeout> | undefined
    list(workspace, chatId, `${wanted}/${times}`).then((gatekeepers) => {
      if (current) setListed({ at, gatekeepers })
    }, (error: unknown) => {
      if (!current) return
      if (isUnauthorized(error)) return setListed({ at, gatekeepers: [] })
      if (times < ASK_AGAIN.length) retry = setTimeout(() => setAgain({ of: wanted, times: times + 1 }), ASK_AGAIN[times])
      else setListed((was) => (was?.at === at ? was : { at, gatekeepers: [] }))
    })
    return () => {
      current = false
      clearTimeout(retry)
    }
  }, [idle, workspace, chatId, at, wanted, times])

  useEffect(() => {
    if (idle || at === undefined) return
    let current = true
    // A connection's logo is only how it is drawn: where the services cannot be read it has none.
    vendorsOf(api).then((vendors) => current && setServices({ api, services: servicesOf(vendors) }), () => {})
    return () => {
      current = false
    }
  }, [api, idle, at])

  const shown = listed !== undefined && listed.at === at ? listed.gatekeepers : undefined
  const asking = shown === undefined ? '' : undescribed(shown).join()
  useEffect(() => {
    if (idle || workspace === undefined || workspaceId === undefined || asking === '') return
    let current = true
    let retry: ReturnType<typeof setTimeout> | undefined
    for (const id of asking.split(',').map(Number)) {
      describe(workspace, workspaceId, id).then((draws) => {
        if (current) setAnswers((was) => new Map(was).set(`${workspaceId}/${id}`, draws))
      }, () => {
        if (!current) return
        if (times >= ASK_AGAIN.length) return setAnswers((was) => new Map(was).set(`${workspaceId}/${id}`, false))
        if (retry !== undefined) return
        retry = setTimeout(() => setAgain({ of: wanted, times: times + 1 }), ASK_AGAIN[times])
      })
    }
    return () => {
      current = false
      clearTimeout(retry)
    }
  }, [idle, workspace, workspaceId, asking, wanted, times])

  const drawn = services?.api === api ? services.services : NO_SERVICES
  const gatekeepers = useMemo(
    () => shown && chatGatekeepersOf(shown, drawn, (id) => answers.get(`${workspaceId}/${id}`)),
    [shown, drawn, answers, workspaceId],
  )
  return usesOnly ? NONE : gatekeepers
}
