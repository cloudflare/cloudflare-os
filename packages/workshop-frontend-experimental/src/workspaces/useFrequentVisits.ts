import { useEffect, useRef, useState } from 'react'
import type { FrequentVisit, VisitTarget } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { visitTargetPinKey } from './shortcutOrder'

// Keeps the latest frequent visits for the signed-in user across route transitions so returning to
// `/` never flashes back to cold-start `lastActive` ordering while a fresh read is in flight.
let cachedForUser: string | undefined
let cachedVisits: FrequentVisit[] = []
const refreshListeners = new Set<() => void>()

const notifyVisitRecorded = () => {
  for (const listener of refreshListeners) listener()
}

/**
 * Records a visit to `target` in the user's account whenever the active workspace or library output
 * changes. Fire-and-forget: failures (such as a dropped connection or a rolling deploy) are ignored.
 */
export const useRecordVisit = (target: VisitTarget | undefined) => {
  const { api, reconnecting } = useApi()
  const kind = target?.kind
  const workspaceId = target?.workspaceId
  const workpieceId = target?.kind === 'output' ? target.workpieceId : undefined
  const key = target ? visitTargetPinKey(target) : undefined
  const lastRecorded = useRef<{ api: unknown; key: string | undefined }>({ api: undefined, key: undefined })

  useEffect(() => {
    if (!kind || !workspaceId || !key) {
      lastRecorded.current = { api, key: undefined }
      return
    }
    if (reconnecting) return
    if (lastRecorded.current.api === api && lastRecorded.current.key === key) return
    lastRecorded.current = { api, key }
    const nextTarget: VisitTarget = kind === 'output'
      ? { kind: 'output', workspaceId, workpieceId: workpieceId! }
      : { kind: 'workspace', workspaceId }
    void api.recordVisit(nextTarget)
      .then(() => notifyVisitRecorded())
      .catch(() => {})
  }, [api, reconnecting, key, kind, workspaceId, workpieceId])
}

/**
 * Reads the user's most frequently visited workspaces and outputs from the account while `enabled`
 * is true (used on bare `/` for hybrid auto-populated shortcuts), refreshing on reconnect and
 * whenever a new visit is recorded.
 */
export const useFrequentVisits = (enabled: boolean): FrequentVisit[] => {
  const { api, user, reconnecting } = useApi()
  const [visits, setVisits] = useState<FrequentVisit[]>(() => (cachedForUser === user.id ? cachedVisits : []))
  const [version, setVersion] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const bump = () => setVersion((n) => n + 1)
    refreshListeners.add(bump)
    return () => {
      refreshListeners.delete(bump)
    }
  }, [enabled])

  useEffect(() => {
    if (cachedForUser !== user.id) {
      cachedForUser = user.id
      cachedVisits = []
      setVisits([])
    }
    if (!enabled || reconnecting) return
    let active = true
    void api.listFrequentVisits()
      .then((next) => {
        if (!active) return
        cachedForUser = user.id
        cachedVisits = next
        setVisits(next)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [api, user.id, enabled, reconnecting, version])

  return visits
}
