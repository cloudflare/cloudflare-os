import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { ChatGatekeeperInfo, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { useActions } from '../../useActions'
import { chatBranchPending } from '../approvals/pendingChangeGroups'
import {
  itemOf, previewKey, type ChatConnectionPreview, type ConnectionPreview, type LoggedConnectionWork,
  type WorkspacePreviewOffers,
} from './connectionPreview'

/** A connection as listed, with what has been learned of it since. */
type ListedConnection = {
  info: ChatGatekeeperInfo
  /** Whether it offers a preview of itself. */
  whole: boolean
  iconUrl?: string
}

const NONE: readonly ListedConnection[] = []

type Listing = {
  overseer: RpcStub<Overseer>
  chatId: number
  offersPreview: WorkspacePreviewOffers
  connections: readonly ListedConnection[]
}

/**
 * The previews of chat `chatId`'s connections, from `Overseer.listChatGatekeepers()`: the whole
 * connection where it offers a preview of its own, and each item the chat's changes named. Those
 * with changes waiting (`pendingPreviews`, see usePendingConnectionPreviews) are among them, as
 * are any such changes the listing does not hold yet. The chat is listed again when `ask()` names
 * a connection, or an item of one, that no listing has answered for (the chat's log holds it, as
 * the listing reads the log), and when `refresh()` is called (a connection was deleted, say).
 * `whole` holds each whole-connection preview by its connection.
 */
export const useChatConnectionPreviews = (
  overseer: RpcStub<Overseer> | null,
  chatId: number | null,
  offersPreview: WorkspacePreviewOffers,
  pendingPreviews: readonly ConnectionPreview[],
) => {
  const [listing, setListing] = useState<Listing | null>(null)
  const [listings, refresh] = useReducer((count: number) => count + 1, 0)
  // What a listing answered for (`answered`): what it held, and what was asked of it, so that a
  // connection's later work, or one the listing leaves out (a model, say), asks nothing more. An
  // item is answered for with the label it was last listed by, so that work naming it otherwise
  // (a file renamed, even back) lists it again. What waits on the listing under way (`requested`)
  // is asked again if it fails. Another chat starts afresh.
  const asked = useRef({
    overseer, chatId, offersPreview, started: false,
    answered: new Map<string, string | undefined>(), requested: new Map<string, string | undefined>(),
  })
  if (asked.current.overseer !== overseer || asked.current.chatId !== chatId ||
      asked.current.offersPreview !== offersPreview) {
    asked.current = { overseer, chatId, offersPreview, started: false, answered: new Map(), requested: new Map() }
  }
  const ask = useCallback((work: readonly LoggedConnectionWork[]) => {
    const { answered, requested, started } = asked.current
    let unanswered = false
    for (const { gatekeeperId, item } of work) {
      const key = previewKey({ gatekeeperId, item: item?.anchor })
      const label = item?.label
      if ((answered.has(key) && answered.get(key) === label) || (requested.has(key) && requested.get(key) === label)) continue
      requested.set(key, label)
      unanswered = true
    }
    // The chat's first listing, when it has yet to start, answers for these.
    if (unanswered && started) refresh()
  }, [])

  useEffect(() => {
    if (!overseer || chatId === null) return
    const { answered, requested } = asked.current
    asked.current.started = true
    let stale = false
    // What is learned of the connection at `index`, kept unless it changes nothing.
    const learn = (index: number, learned: Partial<Pick<ListedConnection, 'whole' | 'iconUrl'>>) => {
      if (stale) return
      setListing(current => {
        const connection = current?.connections[index]
        if (!current || !connection) return current
        const next = { ...connection, ...learned }
        if (next.whole === connection.whole && next.iconUrl === connection.iconUrl) return current
        return { ...current, connections: current.connections.with(index, next) }
      })
    }
    void overseer.listChatGatekeepers(chatId).then(infos => {
      if (stale) return
      // A listing under way when something new was asked is replaced (`stale`), so this one
      // started after everything still requested.
      for (const [key, label] of requested) answered.set(key, label)
      requested.clear()
      for (const info of infos) {
        answered.set(previewKey({ gatekeeperId: info.id }), undefined)
        for (const { anchor, label } of info.items ?? []) answered.set(previewKey({ gatekeeperId: info.id, item: anchor }), label)
      }
      // What the listing tells is shown at once; each connection's icon, and whether one recorded
      // before its listing could tell offers a preview, follow as each answers, so that no slow
      // provider holds back the rest.
      setListing({
        overseer, chatId, offersPreview,
        connections: infos.map(info => ({ info, whole: info.hasGadgetUi === true })),
      })
      infos.forEach((info, index) => {
        let iconAsked = false
        const askIcon = () => {
          if (iconAsked) return
          iconAsked = true
          void offersPreview.iconOf(info.creationSpec).then(iconUrl => learn(index, { iconUrl }))
        }
        if (info.hasGadgetUi !== false || info.items?.length) askIcon()
        void offersPreview.listed(overseer, info).then(whole => {
          // An answer newer than the listing's, a describing already under way, can offer one.
          if (whole && !stale) askIcon()
          learn(index, { whole })
        }, () => {
          // Not offered while its connection cannot be asked (an older one's provider failing to
          // describe it, say), so the connection's next work asks again.
          if (!stale) answered.delete(previewKey({ gatekeeperId: info.id }))
          learn(index, { whole: false })
        })
      })
    }).catch(() => {
      // A use-only session cannot list, and a listing that failed leaves the changes waiting,
      // which are previewed all the same; what it was asked for is asked again by the next work.
      if (!stale) requested.clear()
    })
    return () => {
      stale = true
    }
  }, [overseer, chatId, offersPreview, listings])

  const { pending: actions } = useActions(overseer)
  const connections = listing && listing.overseer === overseer && listing.chatId === chatId &&
    listing.offersPreview === offersPreview ? listing.connections : NONE
  const pendingSignature = JSON.stringify(pendingPreviews)
  const merged = useMemo(() => {
    const listed = connections.flatMap(({ info, whole, iconUrl }): ConnectionPreview[] => [
      ...whole ? [{ gatekeeperId: info.id, title: info.resourceTitle ?? 'Untitled', iconUrl }] : [],
      ...(info.items ?? []).map(({ anchor, label }) => (
        { gatekeeperId: info.id, item: anchor, title: label, connectionTitle: info.resourceTitle, iconUrl })),
    ])
    // What has changes waiting, told from the changes themselves: `pendingPreviews` waits for every
    // connection to say whether it offers a preview, which a slow one would hold back for the rest.
    const pending = new Set(chatBranchPending(actions, chatId).flatMap(entry => entry.type === 'action' && entry.gatekeeperId !== undefined
      ? [previewKey({ gatekeeperId: entry.gatekeeperId, item: itemOf(entry)?.anchor })] : []))
    const icons = new Map(listed.flatMap(({ gatekeeperId, iconUrl }) => iconUrl ? [[gatekeeperId, iconUrl]] : []))
    const byKey = new Map<string, ChatConnectionPreview>()
    for (const preview of [...listed, ...pendingPreviews]) {
      const key = previewKey(preview)
      if (byKey.has(key)) continue
      byKey.set(key, {
        // An item waiting to be listed is drawn under its connection's icon all the same.
        preview: preview.iconUrl || !icons.has(preview.gatekeeperId)
          ? preview : { ...preview, iconUrl: icons.get(preview.gatekeeperId) },
        hasPending: pending.has(key),
      })
    }
    const previews = [...byKey.values()]
    const whole: ReadonlyMap<WorkpieceId, ConnectionPreview> = new Map(previews.flatMap(({ preview }) =>
      preview.item === undefined ? [[preview.gatekeeperId, preview]] : []))
    return { previews, whole }
    // `pendingSignature` names everything `pendingPreviews` holds, which is a new array each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connections, pendingSignature, actions, chatId])
  return { ...merged, refresh, ask }
}
