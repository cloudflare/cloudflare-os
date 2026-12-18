import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { CollaboratorInfo, Overseer, ShareLinkInfo } from '@gadgets/workshop-shared/api'

/** Who has access to a workspace and how. Each list is null until read, or when the user may not read it. */
export type ProjectSharing = {
  collaborators: readonly CollaboratorInfo[] | null
  links: readonly ShareLinkInfo[] | null
}

const UNKNOWN: ProjectSharing = { collaborators: null, links: null }

/**
 * The workspace's collaborators (`listCollaborators()`) and active share links
 * (`listShareLinks()`), read again when `version` changes (the share dialog closing, say).
 */
export const useProjectSharing = (overseer: RpcStub<Overseer>, version: number): ProjectSharing => {
  // Tagged with the overseer, so another workspace's sharing is never shown.
  const [result, setResult] = useState<{ overseer: RpcStub<Overseer>; sharing: ProjectSharing } | null>(null)

  useEffect(() => {
    let cancelled = false
    Promise.all([
      overseer.listCollaborators().catch(() => null),
      overseer.listShareLinks().catch(() => null),
    ]).then(([collaborators, links]) => {
      if (!cancelled) setResult({ overseer, sharing: { collaborators, links } })
    })
    return () => { cancelled = true }
  }, [overseer, version])

  return result?.overseer === overseer ? result.sharing : UNKNOWN
}
