import { useEffect, useState } from 'react'
import { RpcTarget, type RpcStub } from 'capnweb'
import type { Overseer, PresenceParticipant, PresenceSubscriber } from '@gadgets/workshop-shared/api'

/** Who is viewing the workspace now (`Overseer.subscribeToPresence()`), the user included. */
export const usePresence = (overseer: RpcStub<Overseer> | null): readonly PresenceParticipant[] => {
  const [participants, setParticipants] = useState<readonly PresenceParticipant[]>([])

  useEffect(() => {
    if (!overseer) return
    let cancelled = false
    let sub: RpcStub<{}> | null = null
    const roster = new Map<string, PresenceParticipant>()
    const flush = () => {
      if (!cancelled) setParticipants([...roster.values()])
    }

    class PresenceSubscriberImpl extends RpcTarget implements PresenceSubscriber {
      init(list: PresenceParticipant[]) {
        roster.clear()
        for (const p of list) roster.set(p.key, p)
        flush()
      }
      add(p: PresenceParticipant) {
        roster.set(p.key, p)
        flush()
      }
      remove(key: string) {
        roster.delete(key)
        flush()
      }
    }

    overseer.subscribeToPresence(
      new PresenceSubscriberImpl() as unknown as RpcStub<PresenceSubscriber>,
    ).then((stub) => {
      if (cancelled) stub[Symbol.dispose]()
      else sub = stub
    }).catch(() => {})

    return () => {
      cancelled = true
      sub?.[Symbol.dispose]()
      setParticipants([])
    }
  }, [overseer])

  return participants
}
