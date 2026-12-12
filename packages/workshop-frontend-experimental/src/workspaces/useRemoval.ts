import { useState } from 'react'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { SharingSession } from './SharingSession'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Taking someone's access away from their row, one person at a time: at once, as it affects
 * nobody else. `removing` is whose is being taken, and `problem` why the last could not be.
 * Nothing is tried over a lost connection.
 */
export const useRemoval = (session: SharingSession) => {
  const connection = useConnectionNotice()
  const [removing, setRemoving] = useState<string>()
  const [problem, setProblem] = useState<string>()

  const remove = ({ id, name }: { id: string; name: string }) => {
    if (removing !== undefined || connection?.blocked()) return
    setRemoving(id)
    setProblem(undefined)
    session.remove(id)
      .catch((error: unknown) => setProblem(`Couldn’t remove ${name}: ${messageOf(error)}`))
      .finally(() => setRemoving(undefined))
  }

  return { removing, problem, remove }
}
