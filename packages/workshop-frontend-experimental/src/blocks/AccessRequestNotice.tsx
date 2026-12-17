import { useState, type FormEvent } from 'react'
import { ACCESS_REQUEST_MESSAGE_MAX_LENGTH, type AccessRequest } from '@gadgets/workshop-shared/api'
import { Button, EmptyState, TextField, type EmptyStateAction } from '@gadgets/ui'
import { Clock01Icon, SquareLock01Icon } from '@/components/icons'

// How close to the bound a message gets before its length is shown.
const COUNTER_FROM = ACCESS_REQUEST_MESSAGE_MAX_LENGTH - 100

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export type AccessRequestNoticeProps = {
  /** What is asked for, as the page names it: never by its title, which nobody tells them. */
  what: string
  /** Their pending request: none (`null`), or not yet known (`undefined`). */
  request: AccessRequest | null | undefined
  /** Sends the request, or a new message for the one pending. Rejects with why it could not be. */
  onSend: (message: string) => Promise<void>
  /** Opens it again, as they may have been let in since. */
  onTryAgain?: () => void
  /** On a tinted surface, such as the side pane's. */
  onTint?: boolean
  /** Where they hold some of it already: what is said until they ask, in place of their having no access. */
  unrequested?: { title: string; description: string }
  /** Before asking, as asking is said: "Ask for access". */
  askLabel?: string
  /** Shown first, but for while they write: the page's own, such as opening what they do hold. Asking is then not primary. */
  actions?: EmptyStateAction[]
}

/**
 * In place of a workspace or an app someone has no access to: the way to ask whoever shares it
 * for access, with a message if they like, and, once they have, that they are waiting, with the
 * way to change what they said. Nothing tells them of an answer: a denied request is simply gone,
 * and they are asked to ask again; an approved one lets them in the next time they open it.
 */
export const AccessRequestNotice = ({ what, request, onSend, onTryAgain, onTint = false, unrequested, askLabel = 'Ask for access', actions: own = [] }: AccessRequestNoticeProps) => {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<string>()

  if (request === undefined) {
    return <p role="status" className="appears-late p-6 text-center text-base font-medium text-kumo-default">Loading…</p>
  }

  const trimmed = text.trim()
  const over = trimmed.length > ACCESS_REQUEST_MESSAGE_MAX_LENGTH
  const pending = request !== null

  const edit = () => {
    setText(request?.message ?? '')
    setProblem(undefined)
    setEditing(true)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (over || sending) return
    setSending(true)
    setProblem(undefined)
    try {
      await onSend(trimmed)
      setEditing(false)
    } catch (error) {
      setProblem(messageOf(error))
    } finally {
      setSending(false)
    }
  }

  const actions: EmptyStateAction[] = editing ? [] : [
    ...own,
    ...(pending
      ? [{ label: 'Edit message', onClick: edit }, ...(onTryAgain ? [{ label: 'Try again', onClick: onTryAgain }] : [])]
      : [{ label: askLabel, variant: own.length > 0 ? 'secondary' : 'primary', onClick: edit } as const]),
  ]

  return (
    <div className="flex flex-1 flex-col items-center justify-center p-2">
      <EmptyState
        size="section"
        onTint={onTint}
        icon={pending ? Clock01Icon : SquareLock01Icon}
        title={pending ? 'You asked for access' : unrequested?.title ?? `You need access to this ${what}`}
        description={pending
          ? `Whoever shares this ${what} can see your request. Open it again once they’ve let you in.`
          : unrequested?.description ?? 'It hasn’t been shared with you. Ask, and whoever shares it can let you in.'}
        actions={actions}
      >
        {pending && !editing && request.message && (
          <blockquote className="max-w-sm border-s-2 border-kumo-line ps-3 text-start text-base text-pretty whitespace-pre-wrap text-kumo-default">
            {request.message}
          </blockquote>
        )}
        {editing && (
          <form noValidate onSubmit={submit} className="flex w-full max-w-sm flex-col gap-2 text-start">
            <TextField label="Message (optional)" rows={3} autoFocus disabled={sending} value={text} onValueChange={setText} invalid={over} />
            {trimmed.length >= COUNTER_FROM && (
              <p role="status" className={over ? 'text-sm text-kumo-danger' : 'text-sm text-kumo-subtle'}>
                {trimmed.length} of {ACCESS_REQUEST_MESSAGE_MAX_LENGTH} characters{over && ': shorten it to send it'}
              </p>
            )}
            {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={sending} onClick={() => setEditing(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={over || sending}>
                {sending ? 'Sending…' : pending ? 'Save message' : 'Send request'}
              </Button>
            </div>
          </form>
        )}
      </EmptyState>
    </div>
  )
}
