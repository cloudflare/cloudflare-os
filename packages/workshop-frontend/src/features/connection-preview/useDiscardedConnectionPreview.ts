import type { RpcStub } from 'capnweb'
import type { Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { useNewActionEntries } from './useNewActionEntries'

/**
 * Tells `onDiscarded` of each draft connection whose creation is discarded from now on: its
 * connection is gone with it, and so is any preview of it.
 */
export const useDiscardedConnectionPreview = (
  overseer: RpcStub<Overseer> | null,
  onDiscarded: (gatekeeperId: WorkpieceId) => void,
) => {
  useNewActionEntries(overseer, entry => {
    if (entry.type === 'action' && entry.creation && entry.state === 'rejected' && entry.gatekeeperId !== undefined) {
      onDiscarded(entry.gatekeeperId)
    }
  })
}
