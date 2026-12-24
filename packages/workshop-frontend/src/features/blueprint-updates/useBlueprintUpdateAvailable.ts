import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type {
  BlueprintMetadata,
  BlueprintPublicInfo,
  GadgetUpstream,
  PublicApi,
} from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'

/**
 * Whether a blueprint, as it now stands, has a release that a gadget following it has not taken.
 * A blueprint stored before releases were commits names no release, so it never has one. Nor can
 * one be told for a gadget made before gadgets recorded the release they took: an update that
 * may not exist is not announced.
 */
export const hasNewerRelease = (upstream: GadgetUpstream, blueprint: BlueprintMetadata): boolean =>
  upstream.commitId !== undefined && blueprint.commitId !== undefined &&
  blueprint.commitId !== upstream.commitId

/**
 * Whether the blueprint a gadget follows has moved on since the gadget last took a release of it.
 * `upstream` is absent for a gadget whose origin is unknown, and for every gadget in the view of
 * a "use" collaborator, who is not told which blueprint a gadget follows. It names no blueprint
 * for a gadget built from scratch.
 *
 * The blueprint is read when the gadget's upstream changes, which includes the accept of an
 * update, and again every minute while the tab is visible and when it is shown again. Nothing
 * announces a blueprint being republished, so polling is what notices one.
 */
export const useBlueprintUpdateAvailable = (
  publicApi: RpcStub<PublicApi>,
  upstream: GadgetUpstream | undefined,
): boolean => {
  const [followed, setFollowed] = useState<BlueprintPublicInfo | null>(null)
  const blueprintId = upstream?.blueprintId
  const takenRelease = upstream?.commitId

  useEffect(() => {
    if (blueprintId === undefined || takenRelease === undefined) return
    let cancelled = false
    const read = () => publicApi.getBlueprint(blueprintId).then(
      blueprint => { if (!cancelled) setFollowed(blueprint) },
      err => { logRpcFailure('Failed to check a blueprint for updates:', err) },
    )
    const readIfVisible = () => { if (document.visibilityState === 'visible') void read() }
    void read()
    document.addEventListener('visibilitychange', readIfVisible)
    const timer = setInterval(readIfVisible, 60_000)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', readIfVisible)
      clearInterval(timer)
    }
  }, [publicApi, blueprintId, takenRelease])

  // `followed` may still be the blueprint of the gadget selected before this one.
  return upstream !== undefined && followed !== null && followed.id === upstream.blueprintId &&
    hasNewerRelease(upstream, followed.metadata)
}
