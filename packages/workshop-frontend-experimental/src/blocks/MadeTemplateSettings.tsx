import { useState } from 'react'
import { Button, ConfirmMenu, SettingRow, SettingsGroup } from '@gadgets/ui'
import { releaseWords, unfinishedWords, type MadeTemplate } from './CreateTemplateDialog'
import { EditTemplateDialog, type TemplateEdits } from './EditTemplateDialog'
import type { ReadConnections } from './TemplateConnectionFields'
import type { PreparePicture } from './TemplateScreenshotField'

export type MadeTemplateSettingsProps = {
  template: MadeTemplate
  /** What the group is called: "Blueprint", or "Your blueprint" on the blueprint's own page. */
  title: string
  /** Goes to the template's page, from a button across from the title. Left out on that page. */
  onOpen?: () => void
  /** Releasing an update to it, or deleting it, is under way, which its buttons wait for. */
  busy?: boolean
  /** Keeps a new title and what it is for, and what was done to its picture, rejecting with why it could not. */
  onEdit: (edits: TemplateEdits) => Promise<void>
  /** Makes the picture an image chosen from the device is kept as. Left out, editing it changes no picture. */
  prepareScreenshot?: PreparePicture
  /** Reads its gadget's connections, for what it says of each. Left out, editing it changes none of that. */
  readConnections?: ReadConnections
  /** Releases what its gadget has changed since, `template.changes`. Only offered where there is any. */
  onRelease: () => void
  /**
   * Finishes its last change, where that stopped part-way (`template.unfinished`): publishes it
   * again, or deletes it where that is what stopped. Left out, it is not said.
   */
  onRetry?: () => void
  onDelete: () => void
}

/**
 * What its viewer can do about a template they made, as a group of settings with a row for each:
 * editing its title and what it is for, releasing an update (its code as the next version, or
 * only what it is connected to where only that changed), which says it is up to date where there
 * is nothing to release, and deleting it, which asks first; and across from its title, the way to
 * its page. One whose last change stopped part-way has a row before the rest that says so, with
 * the way to send it again.
 */
export const MadeTemplateSettings = ({ template, title, onOpen, busy = false, onEdit, prepareScreenshot, readConnections, onRelease, onRetry, onDelete }: MadeTemplateSettingsProps) => {
  const [editing, setEditing] = useState(false)
  const changes = template.changes
  return (
    <>
      <SettingsGroup
        title={title}
        description={`${template.title || 'Untitled blueprint'} · Version ${template.version}`}
        action={onOpen && <Button onClick={onOpen}>View blueprint</Button>}
      >
        {template.unfinished && onRetry && (
          <SettingRow
            title={unfinishedWords(template.unfinished).status}
            description={template.unfinished === 'delete'
              ? 'It couldn’t be confirmed as deleted, so it may still be listed, or open from its link. Finish deleting it to remove it.'
              : 'It may not show everywhere it is listed yet, or show there as it was. Publishing again sends out its last version, not what the gadget has changed since. If you were deleting it, delete it instead.'}
          >
            <Button variant="primary" disabled={busy} onClick={onRetry}>{unfinishedWords(template.unfinished).action}</Button>
          </SettingRow>
        )}
        <SettingRow title="Edit details" description={prepareScreenshot ? 'Change its title, what it is for, its picture and what it says of its connections. Its code stays as it is.' : 'Change its title and what it is for. Its code stays as it is.'}>
          <Button disabled={busy} onClick={() => setEditing(true)}>Edit…</Button>
        </SettingRow>
        <SettingRow
          title={changes ? releaseWords(changes).action : 'Updates'}
          description={!changes
            ? 'The blueprint has the latest of it.'
            : changes.code
              ? 'It has changes since the blueprint’s last version. They go out as its next version, which anyone who made something from it can update to.'
              : 'What it is connected to has changed since the blueprint’s last version: a connection renamed, swapped or given a new note. Updating sends only that; its code and version stay as they are.'}
        >
          {changes
            ? <Button variant="primary" disabled={busy} onClick={onRelease}>{releaseWords(changes).action}</Button>
            : <span className="inline-flex h-(--control-size) items-center px-(--control-pad) text-(length:--control-text) font-medium text-kumo-subtle">Up to date</span>}
        </SettingRow>
        <SettingRow title="Delete blueprint" description="It’s removed for everyone, including anyone with its link. What people already made from it stays as it is.">
          <ConfirmMenu
            label="Delete"
            title="Delete blueprint?"
            description="It’s removed for everyone, including anyone with its link. What people already made from it stays as it is. This can’t be undone."
            confirmLabel="Delete"
            disabled={busy}
            onConfirm={onDelete}
          />
        </SettingRow>
      </SettingsGroup>
      <EditTemplateDialog
        // Keyed, so that what was typed for one opening is not carried to the next.
        key={`${template.id}:${template.title}:${template.description}:${template.screenshotUrl}`}
        open={editing}
        onOpenChange={setEditing}
        template={{ title: template.title, description: template.description, screenshotUrl: template.screenshotUrl }}
        onSave={onEdit}
        prepareScreenshot={prepareScreenshot}
        readConnections={readConnections}
      />
    </>
  )
}
