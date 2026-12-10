import { useRouter } from '@tanstack/react-router'
import { CreateTemplateDialog } from '@/blocks/CreateTemplateDialog'
import { TemplateCard } from '@/blocks/TemplateCard'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { TemplateSource } from './TemplateStore'
import { withStar } from './libraryStars'
import { annotationsOf } from './templateConnections'
import { screenshotUpload, templateScreenshot } from './templateScreenshot'
import { templateCreator, templateServices, templateType } from './templates'
import { useMadeTemplates } from './useMadeTemplates'
import { templateStore, useTemplates } from './useTemplates'

export type CreateTemplateProps = {
  /** The gadget to make a template from. */
  gadget: TemplateSource
  open: boolean
  onOpenChange: (open: boolean) => void
  /** A published template has a new release. */
  onReleased?: (id: string) => void
}

/**
 * Creating a template from a gadget (`CreateTemplateDialog`) over the templates (`TemplateStore`):
 * own templates are live; co-builders read what its workspace has made while the dialog is open.
 */
export const CreateTemplate = ({ gadget, open, onOpenChange, onReleased }: CreateTemplateProps) => {
  // Connects the store, which whatever else shows the templates may not have yet; what it has read of them is what a template just made is shown from.
  const { state, setStars } = useTemplates()
  const router = useRouter()
  const connection = useConnectionNotice()
  const { workspaceId } = gadget

  const { state: existing, refresh } = useMadeTemplates(workspaceId, gadget.workpieceId, !open)

  const href = (templateId: string) => router.buildLocation({ to: '/library/templates/$templateId', params: { templateId } }).href
  const view = (templateId: string) => {
    onOpenChange(false)
    void router.navigate({ to: '/library/templates/$templateId', params: { templateId } })
  }

  // Asked for by the user: not tried over a lost connection, which says so itself.
  const blocked = () => {
    if (connection?.blocked()) throw new Error('The Workshop is reconnecting.')
  }

  return (
    <CreateTemplateDialog
      // Keyed, so that what was typed for one gadget, or one opening, is not carried to the next.
      key={`${workspaceId}/${gadget.workpieceId}`}
      open={open}
      onOpenChange={onOpenChange}
      title={gadget.title}
      existing={existing}
      onCheckAgain={refresh}
      prepareScreenshot={templateScreenshot}
      readConnections={() => templateStore.connections(gadget)}
      onCreate={async ({ title, description, screenshot, notes }) => {
        blocked()
        try {
          return await templateStore.create(gadget, { title, description, screenshot: screenshot && await screenshotUpload(screenshot), notes: annotationsOf(notes) })
        } catch (error) {
          // It may have been made and stopped part-way, which the workspace then lists, to be finished rather than made again.
          refresh()
          throw error
        }
      }}
      onRelease={async (id, changes) => {
        blocked()
        try {
          await templateStore.release(workspaceId, id, changes)
        } catch (error) {
          refresh()
          throw error
        }
        onReleased?.(id)
      }}
      onRetry={async (id) => {
        blocked()
        await templateStore.retry(workspaceId, id)
        refresh()
        onReleased?.(id)
      }}
      onViewTemplate={view}
      renderTemplate={(templateId) => {
        const made = state.status === 'ready' ? state.templates.find(({ id }) => id === templateId) : undefined
        if (!made || state.status !== 'ready') return undefined
        const { title, description } = made.metadata
        const { noun, icon } = templateType(made)
        return (
          // A card's width, in the middle.
          <div className="mx-auto flex w-60 max-w-full flex-col">
            <TemplateCard
              title={title}
              description={description}
              kind={noun}
              icon={icon}
              creator={templateCreator(made)}
              connections={templateServices(made).map(({ name }) => name)}
              previewUrl={made.screenshotUrl}
              starred={state.stars.includes(templateId)}
              onStarredChange={(on) => setStars(withStar(state.stars, templateId, on))}
              href={href(templateId)}
              onSelect={() => view(templateId)}
            />
          </div>
        )
      }}
      templateHref={href}
    />
  )
}
