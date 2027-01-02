import { useState } from 'react'
import type { AiChatAuthorInfo, CollaboratorInfo } from '@gadgets/workshop-shared/api'
import type { RemovalDialogProps } from '@/blocks/RemovalDialog'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { edgeWords, type RemovalOutcome } from './sharingRules'
import type { SharingSession } from './SharingSession'

/**
 * Taking someone's access away: asks the server what that would do as the question opens, and
 * hands `RemovalDialog` the answer. Those who would lose access through them are kept unless
 * ticked. The person stays named while the dialog goes, after they have gone.
 */
export const useRemoval = ({ session, viewerId, people, onRemoved }: {
  session: SharingSession
  /** The viewer's profile id, whose own invitations are said as theirs. */
  viewerId: string
  /** Everyone whose name may be asked for: the owner, the viewer and those it is shared with. */
  people: readonly (AiChatAuthorInfo | CollaboratorInfo)[]
  /** Someone's access was taken away. */
  onRemoved?: (person: { id: string; name: string }) => void
}) => {
  const connection = useConnectionNotice()
  const [target, setTarget] = useState<{ id: string; name: string }>()
  const [open, setOpen] = useState(false)
  const [outcome, setOutcome] = useState<RemovalOutcome & { of: string }>()
  const [problem, setProblem] = useState<string>()
  const [removing, setRemoving] = useState<Set<string>>(new Set())

  const names = new Map(people.map((person) => ('profile' in person ? [person.profile.id, person.profile.name] : [person.id, person.name])))

  const ask = (person: { id: string; name: string }) => {
    if (connection?.blocked()) return
    setTarget(person)
    setOutcome(undefined)
    setProblem(undefined)
    setRemoving(new Set())
    setOpen(true)
    session.previewRemoval(person.id).then(
      (found) => setOutcome({ ...found, of: person.id }),
      (error: unknown) => setProblem(error instanceof Error ? error.message : String(error)),
    )
  }

  const known = outcome && outcome.of === target?.id ? outcome : undefined
  const dialog: RemovalDialogProps | undefined = target && {
    open,
    onOpenChange: setOpen,
    name: target.name,
    outcome: known && {
      left: known.left,
      dependents: known.dependents.map((person) => ({
        id: person.profile.id,
        name: person.profile.name,
        how: [...new Set(person.addedBy.map((edge) => edgeWords(edge, names, viewerId)))].join(', '),
      })),
    },
    unknown: problem,
    removing,
    onRemovingChange: setRemoving,
    onConfirm: async () => {
      if (connection?.blocked()) throw new Error('Not connected. Try again once it’s back.')
      const keep = (known?.dependents ?? []).map(({ profile }) => profile.id).filter((id) => !removing.has(id))
      await session.remove(target.id, keep)
      setOpen(false)
      onRemoved?.(target)
    },
  }

  return { ask, dialog }
}
