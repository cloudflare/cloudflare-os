import { useState, type FormEvent } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { Banner, Button, Dialog, TextField } from '@gadgets/ui'
import type { ConnectionNote } from './connectionNotes'
import { TemplateConnectionFields, useConnectionNotes, type ReadConnections } from './TemplateConnectionFields'
import { TemplateScreenshotField, useTemplatePicture, type PreparePicture } from './TemplateScreenshotField'

type Fields = { title: string; description: string }

/**
 * What saving keeps of a template: its title and what it is for; what was done to its picture: a
 * new one, `null` where the one it had was taken away, or nothing where it is as it was; and what
 * it says of its gadget's connections, where that was changed (`notes`, by the name of each).
 */
export type TemplateEdits = Fields & { screenshot?: Blob | null; notes?: Record<string, ConnectionNote> }

export type EditTemplateDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What it is called and what it is for now, and its picture, by its address, where it has one. */
  template: Fields & { screenshotUrl?: string }
  /** Keeps what was typed and what was done to its picture, rejecting with why it could not. */
  onSave: (edits: TemplateEdits) => Promise<void>
  /** Makes the picture an image chosen from the device is kept as. Left out, its picture is not changed here. */
  prepareScreenshot?: PreparePicture
  /** Reads its gadget's connections, for what it says of each. Left out, that is not changed here. */
  readConnections?: ReadConnections
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// Where its picture is not changed here, none is ever chosen.
const noPicture: PreparePicture = () => Promise.reject(new Error('Its picture is not changed here.'))

// What the dialog holds while it is open, which starts over each time it is opened.
const EditTemplateContent = ({ template, onSave, prepareScreenshot, readConnections, onOpenChange }: Omit<EditTemplateDialogProps, 'open'>) => {
  const [title, setTitle] = useState(template.title)
  const [description, setDescription] = useState(template.description)
  const picture = useTemplatePicture(prepareScreenshot ?? noPicture)
  const connections = useConnectionNotes(readConnections)
  const [pending, setPending] = useState(false)
  const [problem, setProblem] = useState<string>()

  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (pending || picture.preparing || title.trim() === '') return
    setProblem(undefined)
    setPending(true)
    try {
      await onSave({
        title: title.trim(),
        description: description.trim(),
        ...(picture.picture !== undefined ? { screenshot: picture.picture } : {}),
        ...(Object.keys(connections.changed).length > 0 ? { notes: connections.changed } : {}),
      })
      onOpenChange(false)
    } catch (error) {
      setProblem(`Couldn’t save it: ${messageOf(error)}`)
      setPending(false)
    }
  }

  return (
    <form onSubmit={save} className="flex min-h-0 flex-col">
      <header className="flex items-start gap-3 p-6 pb-5">
        <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
          <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">Edit blueprint</Dialog.Title>
          <Dialog.Description className="text-sm text-pretty text-kumo-subtle">What people see of it on its page. Its code stays as it is: releasing an update is separate.</Dialog.Description>
        </div>
        <Dialog.Close render={(props) => <Button {...props} variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
      </header>
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-1">
        <TextField label="Title" autoFocus value={title} onValueChange={setTitle} />
        <TextField label="What it’s for" rows={3} placeholder="Optional. Shown on the blueprint’s page" value={description} onValueChange={setDescription} />
        {prepareScreenshot && <TemplateScreenshotField {...picture.field} current={template.screenshotUrl} disabled={pending} />}
        {readConnections && <TemplateConnectionFields {...connections.field} disabled={pending} />}
      </div>
      <footer className="flex flex-col gap-3 p-6">
        {problem && <Banner title={problem} />}
        <div className="flex justify-end gap-2">
          <Dialog.Close render={(props) => <Button {...props} disabled={pending}>Cancel</Button>} />
          {/* Not while a picture is being made ready, which it would be saved without. */}
          <Button type="submit" variant="primary" disabled={pending || picture.preparing || title.trim() === ''}>{pending ? 'Saving…' : 'Save'}</Button>
        </div>
      </footer>
    </form>
  )
}

/**
 * Changing what a template made by the viewer is called, what it is for, its picture, and what it
 * says of its gadget's connections, over the page. Saving a change to the last takes the
 * gadget's connections as they are now into the template, as Update connections does.
 */
export const EditTemplateDialog = ({ open, onOpenChange, ...props }: EditTemplateDialogProps) => (
  <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
    <EditTemplateContent {...props} onOpenChange={onOpenChange} />
  </Dialog>
)
