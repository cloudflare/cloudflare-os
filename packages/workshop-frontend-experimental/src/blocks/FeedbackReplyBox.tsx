import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useUnsentWork } from '@/hooks/unsentWork'
import { MAX_FEEDBACK_REPORT_TEXT_LENGTH } from '@gadgets/workshop-shared/api'
import { Button, TextField } from '@gadgets/ui'

// How close to the bound a reply gets before its length is shown.
const COUNTER_FROM = MAX_FEEDBACK_REPORT_TEXT_LENGTH - 200

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Where a reporter replies in the thread of their feedback report, the bound counted as the server
 * counts it: the UTF-16 code units of the text once trimmed. A closed report takes no reply, and
 * says so. What is typed while a reply is sent is kept, and the field has focus again after.
 */
export const FeedbackReplyBox = ({ closed, onReply }: {
  closed: boolean
  /** Sends the reply, and settles once the thread shows it. Resolves false where it was not tried. */
  onReply: (text: string) => Promise<boolean>
}) => {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  // A draft, or a reply being sent, is not lost to a reload the page makes by itself.
  useUnsentWork(sending || text.trim() !== '')
  const [problem, setProblem] = useState<string>()
  const form = useRef<HTMLFormElement>(null)

  const trimmed = text.trim()
  const over = trimmed.length > MAX_FEEDBACK_REPORT_TEXT_LENGTH

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (closed || trimmed === '' || over || sending) return
    setSending(true)
    setProblem(undefined)
    let sent = false
    try {
      sent = await onReply(trimmed)
    } catch (error) {
      setProblem(`Couldn’t send your reply: ${messageOf(error)}`)
    }
    flushSync(() => {
      if (sent) setText((current) => (current === text ? '' : current))
      setSending(false)
    })
    // The button was disabled while the reply was sent, which takes focus from it: the field takes
    // it, unless focus has left the form since.
    const focused = document.activeElement
    if (focused === document.body || form.current?.contains(focused)) form.current?.querySelector('textarea')?.focus()
  }

  return (
    <form ref={form} noValidate onSubmit={submit} className="flex flex-col gap-2 px-5">
      <TextField label="Reply to the admins" rows={3} disabled={closed} value={text} onValueChange={setText} invalid={over} />
      {closed && <p className="text-sm text-kumo-subtle">This report is closed, so it takes no more replies. File another if the problem is back.</p>}
      {trimmed.length >= COUNTER_FROM && (
        <p role="status" className={over ? 'text-sm text-kumo-danger' : 'text-sm text-kumo-subtle'}>
          {trimmed.length} of {MAX_FEEDBACK_REPORT_TEXT_LENGTH} characters{over && ': shorten your reply to send it'}
        </p>
      )}
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
      <div>
        <Button type="submit" variant="primary" disabled={closed || sending || trimmed === '' || over}>{sending ? 'Sending…' : 'Send reply'}</Button>
      </div>
    </form>
  )
}
