import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { BlueprintPublicInfo, GadgetSummary, PublicApi, WorkpieceId } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'
import { hasNewerRelease } from '../blueprint-updates/useBlueprintUpdateAvailable'

/**
 * The gadgets whose blueprint has a release they have not taken, as the gadget menu's "Update from
 * blueprint" tells for one (see useBlueprintUpdateAvailable): each blueprint is read once per set
 * of blueprints followed.
 */
export const useBlueprintUpdates = (
  publicApi: RpcStub<PublicApi>,
  gadgets: readonly GadgetSummary[],
): ReadonlySet<WorkpieceId> => {
  const [blueprints, setBlueprints] = useState<ReadonlyMap<string, BlueprintPublicInfo>>(new Map())
  const followed = [...new Set(gadgets.flatMap(gadget =>
    gadget.upstream?.blueprintId !== undefined && gadget.upstream.commitId !== undefined
      ? [gadget.upstream.blueprintId] : []))].toSorted()
  const followedKey = followed.join()

  useEffect(() => {
    if (followed.length === 0) return
    let cancelled = false
    Promise.all(followed.map(id => publicApi.getBlueprint(id).catch(err => {
      logRpcFailure('Failed to check a blueprint for updates:', err)
      return undefined
    }))).then(found => {
      if (cancelled) return
      setBlueprints(new Map(found.flatMap(blueprint => blueprint ? [[blueprint.id, blueprint] as const] : [])))
    })
    return () => { cancelled = true }
    // oxlint-disable-next-line exhaustive-deps -- `followedKey` stands for `followed`.
  }, [publicApi, followedKey])

  return new Set(gadgets.flatMap(gadget => {
    const blueprint = gadget.upstream?.blueprintId !== undefined
      ? blueprints.get(gadget.upstream.blueprintId) : undefined
    return blueprint && gadget.upstream && hasNewerRelease(gadget.upstream, blueprint.metadata) ? [gadget.id] : []
  }))
}
