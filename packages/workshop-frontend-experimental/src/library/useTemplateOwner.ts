import { useState } from 'react'
import type { BlueprintUnpublishedChanges } from '@gadgets/workshop-shared/api'
import type { TemplateEdits } from '@/blocks/EditTemplateDialog'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { annotationsOf } from './templateConnections'
import { screenshotUpload } from './templateScreenshot'
import { templateStore } from './useTemplates'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What the viewer does to a template they made, from the workspace it was made in: releasing what
 * its gadget has changed since (its code as the next version, or only its connections), and
 * deleting it. Each runs one at a time and not over a lost connection; one that fails says why in
 * `problem`. A successful mutation calls `onChange` with its id, and a deletion also calls
 * `onRemoved`. One that fails calls `onFailed`, as it may have left the template part-way through
 * the change, which `retry` then sends again. Given no workspace, as for one whose workspace is
 * gone or one that was uploaded, it can only be deleted, from the viewer's account (`removeOrphan`).
 */
export const useTemplateOwner = (workspaceId: string | undefined, { onChange, onRemoved, onFailed }: { onChange?: (id: string) => void; onRemoved?: () => void; onFailed?: (id: string) => void } = {}) => {
  const connection = useConnectionNotice()
  // The template being worked on, and why the last could not be.
  const [busy, setBusy] = useState<string>()
  const [problem, setProblem] = useState<string>()

  const run = (id: string, what: string, act: () => Promise<void>) => {
    if (busy !== undefined) return
    setProblem(undefined)
    if (connection?.blocked()) return
    setBusy(id)
    act().then(
      () => {
        setBusy(undefined)
        onChange?.(id)
      },
      (error: unknown) => {
        setBusy(undefined)
        setProblem(`Couldn’t ${what}: ${messageOf(error)}`)
        onFailed?.(id)
      },
    )
  }

  return {
    busy,
    problem,
    release: (id: string, changes: BlueprintUnpublishedChanges) => {
      if (workspaceId !== undefined) run(id, 'update the template', () => templateStore.release(workspaceId, id, changes))
    },
    /** Sends its last change again, where that stopped part-way. */
    retry: (id: string) => {
      if (workspaceId !== undefined) run(id, 'finish the template’s last change', () => templateStore.retry(workspaceId, id))
    },
    /**
     * Keeps a new title and what it is for, what was done to its picture, and what it says of the
     * connections of the gadget it was made from (`gadgetId`), where any of that was changed;
     * rejects with why it could not, for the dialog that asked to say.
     */
    edit: async (id: string, { title, description, screenshot, notes }: TemplateEdits, gadgetId?: number) => {
      if (workspaceId === undefined) throw new Error('Its workspace is gone.')
      if (connection?.blocked()) throw new Error('The Workshop is reconnecting.')
      try {
        await templateStore.update(workspaceId, id, {
          title,
          description,
          screenshot: screenshot && await screenshotUpload(screenshot),
          notes: gadgetId === undefined ? undefined : { workpieceId: gadgetId, annotations: annotationsOf(notes) },
        })
      } catch (error) {
        onFailed?.(id)
        throw error
      }
      onChange?.(id)
    },
    remove: (id: string) => {
      if (workspaceId !== undefined) {
        run(id, 'delete the template', async () => {
          await templateStore.remove(workspaceId, id)
          onRemoved?.()
        })
      }
    },
    /** Deletes one with no workspace to delete it from: one whose workspace is gone, or one the viewer uploaded. */
    removeOrphan: (id: string) => run(id, 'delete the template', async () => {
      await templateStore.removeOrphan(id)
      onRemoved?.()
    }),
  }
}
