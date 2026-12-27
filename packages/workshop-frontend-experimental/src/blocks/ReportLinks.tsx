import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Cancel01Icon } from '@/components/icons'
import { MAX_FEEDBACK_REPORT_LINKS, MAX_FEEDBACK_REPORT_LINK_LENGTH } from '@gadgets/workshop-shared/api'
import { Button, TextField } from '@gadgets/ui'

/** Whether `link` is one a browser follows over http or https: any other is shown as text, never as something to press. */
export const isWebLink = (link: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(link).protocol)
  } catch {
    return false
  }
}

/** Why a typed link cannot be attached, or undefined when it can be sent. */
export const linkRefusal = (link: string): string | undefined => {
  if (link.length > MAX_FEEDBACK_REPORT_LINK_LENGTH) return `A link can be at most ${MAX_FEEDBACK_REPORT_LINK_LENGTH} characters.`
  return isWebLink(link) ? undefined : 'Enter a link that starts with http:// or https://.'
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * The links admins attached to a feedback report (a ticket, a pull request), which only admins see:
 * each as the server returned it, opening in another tab without telling the site where the reader
 * came from. A link is added or removed by replacing the list, so nothing is changed while `links`
 * may be out of date (`stale`).
 */
export const ReportLinks = ({ links, stale = false, onSave }: {
  links: string[]
  /** The server may hold other links than `links`: replacing the list then could drop one that was saved. */
  stale?: boolean
  /** Replaces the report's links, and settles once `links` is what the server then holds. Resolves false where it was not tried. */
  onSave: (links: string[]) => Promise<boolean>
}) => {
  const [typed, setTyped] = useState('')
  const [saving, setSaving] = useState<'attach' | 'remove'>()
  const [problem, setProblem] = useState<string>()
  const full = links.length >= MAX_FEEDBACK_REPORT_LINKS
  const block = useRef<HTMLDivElement>(null)

  // A save disables the buttons, a removed link takes its button with it, and the tenth link takes
  // the form. Focus that went with them goes to the field a link is added in, or to the block once
  // the list is full.
  const wasSaving = useRef(false)
  useEffect(() => {
    if (saving !== undefined) {
      wasSaving.current = true
      return
    }
    if (!wasSaving.current) return
    wasSaving.current = false
    if (document.activeElement === null || document.activeElement === document.body) {
      (block.current?.querySelector<HTMLElement>('input') ?? block.current)?.focus()
    }
  }, [saving, links])

  const save = async (change: 'attach' | 'remove', next: string[], failure: string) => {
    setSaving(change)
    setProblem(undefined)
    try {
      return await onSave(next)
    } catch (error) {
      setProblem(`${failure}: ${messageOf(error)}`)
      return false
    } finally {
      setSaving(undefined)
    }
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    const link = typed.trim()
    if (link === '' || saving || full || stale) return
    const refusal = linkRefusal(link)
    if (refusal) return setProblem(refusal)
    if (await save('attach', [...links, link], 'Couldn’t attach the link')) setTyped((current) => (current === typed ? '' : current))
  }

  return (
    <div ref={block} tabIndex={-1} className="flex flex-col gap-3 py-4 outline-none">
      <p className="text-sm text-kumo-subtle">A ticket or a pull request, for example. Only admins see them.</p>
      {links.length > 0 && (
        <ul className="flex flex-col gap-1">
          {links.map((link, index) => (
            // A list can hold a link twice, so a row is told apart by its place as well.
            <li key={`${index}:${link}`} className="flex items-center gap-2">
              {isWebLink(link)
                ? <a href={link} target="_blank" rel="noreferrer noopener" className="min-w-0 flex-1 text-base break-all text-kumo-default underline underline-offset-2">{link}</a>
                : <span className="min-w-0 flex-1 text-base break-all text-kumo-default">{link}</span>}
              <Button variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label={`Remove the link ${link}`} disabled={saving !== undefined || stale}
                onClick={() => void save('remove', links.filter((_, other) => other !== index), 'Couldn’t remove the link')} />
            </li>
          ))}
        </ul>
      )}
      {full
        ? <p className="text-sm text-kumo-subtle">A report holds at most {MAX_FEEDBACK_REPORT_LINKS} links.</p>
        : (
            <form noValidate onSubmit={add} className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <TextField label="Add a link" placeholder="https://…" autoComplete="off" value={typed} onValueChange={(value) => { setTyped(value); setProblem(undefined) }} />
              </div>
              <Button type="submit" disabled={typed.trim() === '' || saving !== undefined || stale}>{saving === 'attach' ? 'Attaching…' : 'Attach'}</Button>
            </form>
          )}
      {stale && <p className="text-sm text-kumo-subtle">Read the report again to change its links.</p>}
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
    </div>
  )
}
