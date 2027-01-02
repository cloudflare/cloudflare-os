import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react'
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
 * kind are bounded apart, and it says when those of the chosen kind are full. What is written
 * and not sent can be kept by whoever outlasts it (`draft`), for it to start from when it is
 * shown again: with an entry that is still being sent it goes on as though it had sent it, and
 * says so if that fails.
 */
export const ReportComposer = ({ entries, onAdd, draft }: {
  /** The thread as last read. */
  entries: FeedbackReportEntry[]
  /** Writes the entry, and settles once the thread shows it. Resolves false where it was not tried. */
  onAdd: (text: string, visibility: Visibility) => Promise<boolean>
  /**
   * What was written here before and not sent, to start from, with why it was not added where a
   * send of it failed unseen (`initial`); an entry sent from here before this was shown that is
   * still on its way, by what was sent and how that ends (`sending`); and where each change to
   * what is written is kept.
   */
  draft?: {
    initial?: { text: string; visibility: Visibility; problem?: string }
    sending?: { text: string; settled: Promise<{ sent: boolean; problem?: string }> }
    onChange: (draft: { text: string; visibility: Visibility }) => void
  }
}) => {
  // The send this was shown during, if there was one: it is waited on as its own would be.
  const [inherited] = useState(draft?.sending)
  const [visibility, setVisibility] = useState<Visibility>(draft?.initial?.visibility ?? 'admins')
  const [text, setText] = useState(draft?.initial?.text ?? '')
  // What is written now, for what was typed while an entry was sent to be told from it.
  const written = useRef(text)
  const write = (next: string, to: Visibility = visibility) => {
    written.current = next
    setText(next)
    setVisibility(to)
    draft?.onChange({ text: next, visibility: to })
  }
  // Whether this is still shown: an entry can finish sending after it is gone, when the draft
  // kept for it may be one another composer has written since, and is not this one's to change.
  const shown = useRef(true)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])
  const [sending, setSending] = useState(inherited !== undefined)
  // A draft, or a reply being sent, is not lost to a reload the page makes by itself.
  useUnsentWork(sending || text.trim() !== '')
  const [problem, setProblem] = useState(draft?.initial?.problem === undefined ? undefined : `Couldn’t add to the thread: ${draft.initial.problem}`)
  const form = useRef<HTMLFormElement>(null)

  // How the send it was shown during ended, as its own would: what was sent is cleared unless
  // more was written over it, and why it was not sent is said, with what was written left.
  const inheritedSettled = useEffectEvent((outcome: { sent: boolean; problem?: string }, sentText: string) => {
    if (outcome.sent) write(written.current === sentText ? '' : written.current, 'admins')
    else if (outcome.problem !== undefined) setProblem(`Couldn’t add to the thread: ${outcome.problem}`)
    setSending(false)
  })
  useEffect(() => {
    if (!inherited) return
    let current = true
    void inherited.settled.then((outcome) => {
      if (current) inheritedSettled(outcome, inherited.text)
    })
    return () => {
      current = false
    }
  }, [inherited])

  const kind = KINDS[visibility]
  const trimmed = text.trim()
  const over = trimmed.length > MAX_FEEDBACK_REPORT_TEXT_LENGTH
  // An admin's entry says how their call reached the deployment; a bare change of status has no text and is not counted, nor
  // is one the admin connection wrote, which is bounded apart.
  const added = entries.filter((entry) => entry.via !== undefined && entry.via !== 'gatekeeper' && entry.text !== '' && entry.visibility === visibility).length
  const full = added >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES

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
      // What was typed while it was sent is kept.
      if (sent && shown.current) write(written.current === text ? '' : written.current, 'admins')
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
          : <Select aria-label="Who reads this" value={visibility} onValueChange={(to) => write(text, to)}
              options={(['admins', 'public'] as const).map((id) => ({ id, label: KINDS[id].name }))} />}
      </div>
      <p role="status" className="text-sm text-kumo-subtle">{kind.consequence}</p>
      <TextField label={kind.field} rows={3} value={text} onValueChange={(next) => write(next)} invalid={over} />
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
