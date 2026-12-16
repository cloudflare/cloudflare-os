import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useUnsentWork } from '@/hooks/unsentWork'
import { MAX_FEEDBACK_REPORT_TEXT_LENGTH, MAX_FEEDBACK_REPORT_THREAD_ENTRIES, type FeedbackReportEntry } from '@gadgets/workshop-shared/api'
import { Button, Select, TextField } from '@gadgets/ui'

type Visibility = FeedbackReportEntry['visibility']

// How close to the bound an entry gets before its length is shown.
const COUNTER_FROM = MAX_FEEDBACK_REPORT_TEXT_LENGTH - 200

// What each choice of who reads an entry says of itself, its field and its button.
const KINDS: Record<Visibility, { name: string; consequence: string; field: string; send: string; full: string }> = {
  admins: {
    name: 'Admins only',
    consequence: 'Only admins read this note. The reporter never sees it.',
    field: 'Note for the admins',
    send: 'Add admins-only note',
    full: `This thread holds ${MAX_FEEDBACK_REPORT_THREAD_ENTRIES} admins-only notes, which is as many as it takes.`,
  },
  public: {
    name: 'Public',
    consequence: 'The reporter will read this reply.',
    field: 'Reply to the reporter',
    send: 'Send public reply',
    full: `This thread holds ${MAX_FEEDBACK_REPORT_THREAD_ENTRIES} public replies from admins, which is as many as it takes.`,
  },
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Where an admin writes in a feedback report's thread: a note for the admins alone, or a reply the
 * reporter reads. It starts as a note, and is one again after each entry sent, so that nothing is
 * made public by a slip, and what is chosen says who will read it. The admins' entries of each
 * kind are bounded apart, and it says when those of the chosen kind are full.
 */
export const ReportComposer = ({ entries, onAdd }: {
  /** The thread as last read. */
  entries: FeedbackReportEntry[]
  /** Writes the entry, and settles once the thread shows it. Resolves false where it was not tried. */
  onAdd: (text: string, visibility: Visibility) => Promise<boolean>
}) => {
  const [visibility, setVisibility] = useState<Visibility>('admins')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  // A draft, or a reply being sent, is not lost to a reload the page makes by itself.
  useUnsentWork(sending || text.trim() !== '')
  const [problem, setProblem] = useState<string>()
  const form = useRef<HTMLFormElement>(null)

  const kind = KINDS[visibility]
  const trimmed = text.trim()
  const over = trimmed.length > MAX_FEEDBACK_REPORT_TEXT_LENGTH
  // An admin's entry says how their call reached the deployment; a bare change of status has no text and is not counted, nor
  // is one the admin connection wrote, which is bounded apart.
  const written = entries.filter((entry) => entry.via !== undefined && entry.via !== 'gatekeeper' && entry.text !== '' && entry.visibility === visibility).length
  const full = written >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (full || trimmed === '' || over || sending) return
    setSending(true)
    setProblem(undefined)
    let sent = false
    try {
      sent = await onAdd(trimmed, visibility)
    } catch (error) {
      setProblem(`Couldn’t add to the thread: ${messageOf(error)}`)
    }
    flushSync(() => {
      if (sent) {
        // What was typed while it was sent is kept.
        setText((current) => (current === text ? '' : current))
        setVisibility('admins')
      }
      setSending(false)
    })
    const focused = document.activeElement
    if (focused === document.body || form.current?.contains(focused)) form.current?.querySelector('textarea')?.focus()
  }

  return (
    <form ref={form} noValidate onSubmit={submit} className="flex flex-col gap-2 px-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm font-medium text-kumo-default">Who reads this</span>
        {/* Who reads what is being sent cannot change under it: a retry goes to the same readers. */}
        {sending
          ? <span className="text-sm text-kumo-default">{KINDS[visibility].name}</span>
          : <Select aria-label="Who reads this" value={visibility} onValueChange={setVisibility}
              options={(['admins', 'public'] as const).map((id) => ({ id, label: KINDS[id].name }))} />}
      </div>
      <p role="status" className="text-sm text-kumo-subtle">{kind.consequence}</p>
      <TextField label={kind.field} rows={3} value={text} onValueChange={setText} invalid={over} />
      {trimmed.length >= COUNTER_FROM && (
        <p role="status" className={over ? 'text-sm text-kumo-danger' : 'text-sm text-kumo-subtle'}>
          {trimmed.length} of {MAX_FEEDBACK_REPORT_TEXT_LENGTH} characters{over && ': shorten it to send it'}
        </p>
      )}
      {full && <p className="text-sm text-kumo-subtle">{kind.full}</p>}
      {problem && <p role="alert" className="text-sm text-kumo-danger">{problem}</p>}
      <div>
        <Button type="submit" variant="primary" disabled={full || sending || trimmed === '' || over}>{sending ? 'Sending…' : kind.send}</Button>
      </div>
    </form>
  )
}
