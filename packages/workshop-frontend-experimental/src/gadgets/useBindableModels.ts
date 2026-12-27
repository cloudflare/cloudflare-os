import { useEffect, useState } from 'react'
import type { ModelKind } from '@gadgets/workshop-shared/api'
import { defaultModelOf } from '@/chat/defaultModel'
import { useApi } from '@/rpc/ApiContext'

/** One of the user's models that a gadget's code can be given. */
export type BindableModel = { id: string; name: string; kind: ModelKind }

/**
 * The models a gadget's code can be given (`listModels()`): the language models, then the decision
 * models, with the one to start on, the model the user's messages are answered by, the kinds that
 * could not be read (`unread`), which are not the same as none, and the connection they were read
 * over (`api`), which a restored one replaces only once it has read them again. Undefined until read. Read
 * again each time `open` becomes
 * true, for a dialog that stays mounted while closed, and undefined again until then: the last
 * opening's may offer a model gone since.
 */
export const useBindableModels = (open = true) => {
  const { api, reconnecting } = useApi()
  // Which opening this is, so that what was read for an earlier one is not offered as this one's.
  const [opening, setOpening] = useState(0)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setOpening(opening + 1)
  }
  const [models, setModels] = useState<{
    models: BindableModel[]
    initial?: string
    unread: ModelKind[]
    api: typeof api
    opening: number
  }>()

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` reads them. Closed,
    // they are read once it opens.
    if (reconnecting || !open) return
    let current = true
    // Each kind apart, so that one that could not be read leaves the other offered.
    void Promise.all([
      api.listModels().then((list) => ({ list }), () => undefined),
      api.listModels('decision').then((list) => ({ list }), () => undefined),
      api.getPreferredModel().catch(() => null),
    ]).then(([language, decision, preferred]) => {
      if (!current) return
      setModels({
        models: [
          ...(language?.list ?? []).map(({ id, name }) => ({ id, name, kind: 'language' as const })),
          ...(decision?.list ?? []).map(({ id, name }) => ({ id, name, kind: 'decision' as const })),
        ],
        initial: language && defaultModelOf(language.list, preferred)?.id,
        unread: [...(language ? [] : ['language' as const]), ...(decision ? [] : ['decision' as const])],
        api,
        opening,
      })
    })
    return () => {
      current = false
    }
  }, [api, reconnecting, open, opening])

  // A reconnection is the same opening, so the last read stays up until the new connection's
  // replaces it, as the lists elsewhere do.
  return models?.opening === opening ? models : undefined
}
