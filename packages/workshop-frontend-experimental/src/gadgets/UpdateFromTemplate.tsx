import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { GadgetUpstream } from '@gadgets/workshop-shared/api'
import type { SetupModel } from '@/blocks/UseTemplateDialog'
import { UpdateFromTemplateDialog, type UpdateTemplate } from '@/blocks/UpdateFromTemplateDialog'
import { useDefaultModel } from '@/chat/useDefaultModel'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useTemplateReader } from '@/rpc/PublicApiContext'
import { TemplateReference } from './templateReference'
import { proposeTemplateUpdate, templateUpdateStatus } from './templateUpdate'
import type { BlueprintInfo } from './useGadgetSettings'

export type UpdateFromTemplateProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  gadgetId: number
  /** The gadget's title. */
  title: string
  /** What it follows, which names the template. Left out where it follows none. */
  upstream?: GadgetUpstream & { blueprintId: string }
  /** The template it follows as it now stands: undefined while it is read, null once it is not there. */
  template?: BlueprintInfo | null
  /**
   * It is updated from another template, named by its link or ID, rather than from the one it
   * follows: the way to switch it to another, and the only way for one that follows none.
   */
  other?: boolean
  /** Recheck the published release after asking the server to apply it. */
  onChecked: () => void
  /** The update was proposed in a new chat, which is where it is tried and accepted: go there. */
  onProposed: (chatId: number) => void
}

/** The user's models, read while `open`; undefined until they are, and none where they cannot be. */
const useReviewers = (open: boolean) => {
  const { api, reconnecting } = useApi()
  const [models, setModels] = useState<SetupModel[]>()
  useEffect(() => {
    if (!open || reconnecting) return
    let current = true
    api.listModels().then(
      (listed) => {
        if (current) setModels(listed.map(({ id, name }) => ({ id, name })))
      },
      // Then there is only No agent, which still updates it.
      () => {
        if (current) setModels([])
      },
    )
    return () => {
      current = false
    }
  }, [api, reconnecting, open])
  return models
}

/**
 * The template named by what is typed (`TemplateReference`), looked up in the published record
 * (`PublicApi.getBlueprint()`), as a template's page reads one that is not listed. What it holds
 * lasts as long as whatever uses it: key that by each opening, so that each starts with nothing typed.
 */
const useNamedTemplate = () => {
  const reader = useTemplateReader()
  // The reader it looks up with, read when it does: there is none between connections.
  const latest = useRef(reader)
  useEffect(() => {
    latest.current = reader
  }, [reader])
  const [reference] = useState(() => new TemplateReference<UpdateTemplate>(async (id) => {
    if (!latest.current) throw new Error('There is no connection to look it up over.')
    const found = await latest.current.getBlueprint(id)
    return found && { title: found.metadata.title || 'Untitled blueprint', description: found.metadata.description || undefined, version: found.metadata.version }
  }))
  return { reference, ...useSyncExternalStore(reference.subscribe, reference.getSnapshot) }
}

/**
 * Updates a gadget from a template (`UpdateFromTemplateDialog`): the one it follows, or, with
 * `other`, another named by its link or ID, which it follows once the update is accepted. The
 * update is proposed in a new chat (`proposeTemplateUpdate`), reviewed by the model the user's
 * messages are answered by unless another, or none, is chosen, and the chat is gone to once it is
 * there.
 */
export const UpdateFromTemplate = ({ open, onOpenChange, workspaceId, gadgetId, title, upstream, template, other = false, onChecked, onProposed }: UpdateFromTemplateProps) => {
  const { api } = useApi()
  const connection = useConnectionNotice()
  const models = useReviewers(open)
  const preferred = useDefaultModel()
  const { reference, text, lookup } = useNamedTemplate()
  // Wrapped, so that No agent (null) is told from nothing chosen.
  const [chosen, setChosen] = useState<{ id: string | null }>()
  const reviewer = chosen ? chosen.id
    : preferred.status === 'ready' ? preferred.id
      : preferred.status === 'loading' ? undefined : null
  // The one it is updated from: the one named and found, else the one it follows.
  const templateId = other ? (lookup.status === 'found' ? lookup.id : undefined) : upstream?.blueprintId

  return (
    <UpdateFromTemplateDialog
      open={open}
      onOpenChange={onOpenChange}
      gadget={title}
      template={template && { ...template, status: templateUpdateStatus(upstream, template) }}
      other={other ? { reference: text, onReferenceChange: reference.set, lookup, switches: upstream !== undefined && template != null } : undefined}
      models={models}
      reviewer={reviewer}
      onReviewerChange={(id) => setChosen({ id })}
      onUpdate={async (allowUnrelated) => {
        if (connection?.blocked() || reviewer === undefined || templateId === undefined) return { outcome: 'blocked' }
        const result = await proposeTemplateUpdate(() => api.openWorkspace(workspaceId), gadgetId, templateId, { reviewer, allowUnrelated })
        if (result.outcome === 'upToDate' || result.outcome === 'proposed') onChecked()
        if (result.outcome === 'proposed') {
          onOpenChange(false)
          onProposed(result.chatId)
        }
        return result
      }}
    />
  )
}
