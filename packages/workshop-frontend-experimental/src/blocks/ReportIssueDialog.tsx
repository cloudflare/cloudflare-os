import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Camera01Icon, Cancel01Icon, CheckmarkCircle02Icon, ImageAdd01Icon } from '@/components/icons'
import {
  ADMIN_GRANT_LIFETIME_SECONDS,
  ISSUE_REPORT_PRIORITIES,
  MAX_ISSUE_REPORT_IMAGES,
  MAX_ISSUE_REPORT_TEXT_LENGTH,
  type IssueReportPriority,
} from '@gadgets/workshop-shared/api'
import { Banner, Button, Dialog, LinkButton, Select, TextField } from '@gadgets/ui'
import { useUnsentWork } from '@/hooks/unsentWork'
import { canCaptureTab, captureTab } from './captureTab'
import { ISSUE_PRIORITY_NAMES } from './issueLabels'
import { REPORT_IMAGE_ACCEPT } from './reportImage'
import { useReportImages } from './useReportImages'

const GRANT_HOURS = ADMIN_GRANT_LIFETIME_SECONDS / 3600

// How close to the bound the text gets before its length is shown.
const COUNTER_FROM = MAX_ISSUE_REPORT_TEXT_LENGTH - 200

/** What the reporter lets admins read with the report: nothing beyond metadata, or content under a grant. */
export type ReportAccess = 'metadata' | 'workspace' | 'account'

const ACCESS_NAMES: Record<ReportAccess, string> = {
  metadata: 'Metadata only',
  workspace: 'Content of this workspace',
  account: 'Content of all my workspaces',
}

/** A report as it is sent: what went wrong, its priority, its images in order, and the access given with it. */
export type ReportDraft = {
  text: string
  priority: IssueReportPriority
  images: { name: string; blob: Blob }[]
  access: ReportAccess
}

export type ReportIssueDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * The grants it offers beside metadata only. The server decides who may give one; these keep
   * an option nobody could use out of sight.
   */
  offers: { workspace: boolean; account: boolean }
  /**
   * Files the report, then its images and the grant one at a time. Resolves with what did not go
   * with it, each said in a line; rejects with why the report itself could not be filed, which
   * leaves the draft as it was. Resolves with nothing where it was not tried (the connection is
   * down), which leaves the draft as it was too.
   */
  onSubmit: (draft: ReportDraft) => Promise<{ failures: string[] } | undefined>
  /** Goes to Issues, where the report is followed. Absent on that page. */
  onOpenMyIssues?: () => void
  /** Issues' address, so that it can be opened in another tab. */
  myIssuesHref?: string
  /** What the report is about, where it names a workspace (see aboutText()). */
  about?: string
}

type Phase =
  | { step: 'draft'; problem?: string }
  | { step: 'sending' }
  /** The report is filed and stays filed; `failures` names what did not go with it. */
  | { step: 'filed'; failures: string[] }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// Whether what is dragged over the dialog holds files, which it takes as images.
const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')

const Header = ({ title, description, busy }: { title: string; description: ReactNode; busy: boolean }) => (
  <header className="flex items-start gap-3 p-6 pb-5">
    <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
      <Dialog.Title className="text-lg font-medium wrap-anywhere text-kumo-default">{title}</Dialog.Title>
      <Dialog.Description className="text-sm text-pretty text-kumo-subtle">{description}</Dialog.Description>
    </div>
    <Dialog.Close render={(props) => <Button {...props} variant="ghost" disabled={busy} icon={<Cancel01Icon weight="bold" />} aria-label="Close" className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />} />
  </header>
)

// What the dialog holds while it is open: whoever opens it mounts it anew for each report.
const ReportIssueContent = ({ offers, onSubmit, onOpenMyIssues, myIssuesHref, about, onClose, hiddenForCapture }: Omit<ReportIssueDialogProps, 'open' | 'onOpenChange'> & {
  onClose: () => void
  /** True while the dialog is out of sight for a capture, which no key press may close. */
  hiddenForCapture: { current: boolean }
}) => {
  const [text, setText] = useState('')
  const [priority, setPriority] = useState<IssueReportPriority>('medium')
  const [access, setAccess] = useState<ReportAccess>('metadata')
  const [phase, setPhase] = useState<Phase>({ step: 'draft' })
  const [captureProblem, setCaptureProblem] = useState<string>()
  const [dropping, setDropping] = useState(false)
  const images = useReportImages()
  const content = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const captureButton = useRef<HTMLButtonElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const done = useRef<HTMLParagraphElement>(null)
  // The latest press of Capture while the browser's prompt for it can still be unanswered: a
  // close, another press or an unmount withdraws it, as a prompt can stay unanswered for good.
  const capturePress = useRef<AbortController | null>(null)
  useEffect(() => () => capturePress.current?.abort(), [])
  const captures = useRef(0)
  // Set by a capture that fills the last place, for the Remove button of its picture to take focus.
  const focusLastPreview = useRef(false)
  // A capture whose stream arrived and whose picture is not among the images yet.
  const [capturing, setCapturing] = useState(false)

  const choices = (['metadata', 'workspace', 'account'] as const).filter((choice) => choice === 'metadata' || offers[choice])
  // Counted as the server counts it: UTF-16 code units of the text once trimmed.
  const trimmed = text.trim()
  const over = trimmed.length > MAX_ISSUE_REPORT_TEXT_LENGTH
  const drafting = phase.step === 'draft'
  const busy = phase.step === 'sending'
  // A draft, or a report being sent, is not lost to a reload the page makes by itself.
  useUnsentWork(busy || (drafting && (text.trim() !== '' || images.images.length > 0)))

  useEffect(() => {
    if (phase.step === 'filed') done.current?.focus()
  }, [phase.step])

  // `fromButton` when Add images had focus: files that fill the last slot disable it, so the last
  // Remove button takes focus instead, as after a capture.
  const addFiles = (files: File[], fromButton = false) => {
    if (!drafting || files.length === 0) return
    setCaptureProblem(undefined)
    const before = images.images.length
    if (fromButton && before + files.length >= MAX_ISSUE_REPORT_IMAGES) focusLastPreview.current = true
    void images.add(files.map((file) => ({ blob: file, name: file.name || 'Pasted image' })))
      .then((added) => { if (before + added < MAX_ISSUE_REPORT_IMAGES) focusLastPreview.current = false })
  }

  const pasteImages = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData.files)
    if (files.length === 0) return
    event.preventDefault()
    addFiles(files)
  }

  // Takes the dialog and its backdrop out of the capture's picture without unmounting them, so the
  // draft stays, and inert meanwhile, as a key press cannot reach what nobody can see. What puts
  // the dialog back gives the Capture button focus again.
  const hideForCapture = () => {
    const popup = content.current?.closest<HTMLElement>('[role="dialog"]')
    if (!popup) return () => {}
    const layer = popup.closest<HTMLElement>('[data-base-ui-portal]')
    const hidden = layer ? [layer] : [popup, ...(popup.previousElementSibling instanceof HTMLElement ? [popup.previousElementSibling] : [])]
    for (const element of hidden) element.style.visibility = 'hidden'
    popup.inert = true
    hiddenForCapture.current = true
    return () => {
      hiddenForCapture.current = false
      popup.inert = false
      for (const element of hidden) element.style.visibility = ''
      captureButton.current?.focus()
    }
  }

  const capture = async () => {
    // One capture at a time: a press while the last one's picture is prepared does nothing. The
    // button stays enabled, as disabling it would take focus from it just as the dialog returns.
    if (hiddenForCapture.current || images.full || !drafting || capturing) return
    capturePress.current?.abort()
    const press = new AbortController()
    capturePress.current = press
    setCaptureProblem(undefined)
    try {
      // Once the dialog is back and until its picture is among the images, the report waits for
      // it: while the dialog is out of sight nothing in it can be pressed.
      const hide = () => {
        const restore = hideForCapture()
        return () => {
          restore()
          setCapturing(true)
        }
      }
      const picture = await captureTab({ hide, signal: press.signal })
      if (picture) {
        focusLastPreview.current = images.images.length === MAX_ISSUE_REPORT_IMAGES - 1
        const added = await images.add([{ blob: picture, name: `Tab capture ${++captures.current}` }])
        if (added === 0) focusLastPreview.current = false
      }
    } catch (error) {
      // A press that was withdrawn says nothing, as it adds nothing.
      if (!press.signal.aborted) setCaptureProblem(`Couldn’t capture this tab: ${messageOf(error)}`)
    } finally {
      setCapturing(false)
    }
  }

  // Send report is disabled while the report is sent, which leaves focus on nothing: a refused
  // report hands it back to Send, beside the problem, unless it was taken elsewhere meanwhile.
  const sendButton = useRef<HTMLButtonElement>(null)
  const refused = useRef(false)
  useEffect(() => {
    if (!refused.current || phase.step !== 'draft') return
    refused.current = false
    if (document.activeElement === null || document.activeElement === document.body) sendButton.current?.focus()
  }, [phase])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!drafting || trimmed === '' || over || images.adding || capturing) return
    // A picture taken from here on would miss the report.
    capturePress.current?.abort()
    setPhase({ step: 'sending' })
    try {
      const sent = await onSubmit({ text: trimmed, priority, images: images.images.map(({ name, blob }) => ({ name, blob })), access })
      setPhase(sent ? { step: 'filed', failures: sent.failures } : { step: 'draft' })
    } catch (error) {
      refused.current = true
      setPhase({ step: 'draft', problem: `Couldn’t file your report: ${messageOf(error)}` })
    }
  }

  if (phase.step === 'filed') {
    return (
      <div ref={content}>
        <Header title="Report filed" description="This deployment’s admins answer in Issues, where you can follow it." busy={false} />
        <div className="flex flex-col gap-4 px-6">
          <p ref={done} tabIndex={-1} role="status" className="flex items-center gap-2 text-base text-kumo-default outline-none">
            <CheckmarkCircle02Icon aria-hidden="true" weight="fill" className="size-5 shrink-0 text-kumo-success" />
            Your report is with the admins.
          </p>
          {phase.failures.length > 0 && (
            <div role="alert" className="flex flex-col gap-1 text-sm text-kumo-danger">
              <p>Not everything went with it:</p>
              <ul className="list-disc pl-5">
                {/* Written once and never reordered: the index is the key. */}
                {phase.failures.map((failure, index) => <li key={index}>{failure}</li>)}
              </ul>
            </div>
          )}
        </div>
        <footer className="flex justify-end gap-2 p-6">
          {onOpenMyIssues && (
            <LinkButton href={myIssuesHref} onClick={() => { onClose(); onOpenMyIssues() }} className="inline-flex h-(--control-size) items-center rounded-full px-(--control-pad) font-medium text-kumo-default ring-1 ring-kumo-line hover:bg-kumo-tint">
              Open Issues
            </LinkButton>
          )}
          <Button variant="primary" onClick={onClose}>Done</Button>
        </footer>
      </div>
    )
  }

  const problems = captureProblem === undefined ? images.problems : [...images.problems, captureProblem]
  return (
    <div
      ref={content}
      className="flex min-h-0 flex-col"
      onPaste={pasteImages}
      onDragOver={(event) => {
        if (!carriesFiles(event)) return
        // Always taken, so that a file dropped here never opens in the tab over the draft: one
        // the dialog cannot take now is refused as a drop.
        event.preventDefault()
        if (!drafting || images.full) {
          event.dataTransfer.dropEffect = 'none'
          return
        }
        setDropping(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(event) => {
        setDropping(false)
        if (!carriesFiles(event)) return
        event.preventDefault()
        if (drafting) addFiles(Array.from(event.dataTransfer.files))
      }}
    >
      <form noValidate onSubmit={submit} className="flex min-h-0 flex-col">
        <Header title="Report issue" busy={busy} description={(
          <>
            Tell this deployment’s admins what went wrong. They answer in{' '}
            {/* Not while it is sent: what goes with the report is said here once it is filed. */}
            {onOpenMyIssues && !busy
              ? <LinkButton href={myIssuesHref} onClick={() => { onClose(); onOpenMyIssues() }} className="font-medium text-kumo-default underline underline-offset-2">Issues</LinkButton>
              : 'Issues'}.
          </>
        )} />
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 pb-1">
          {about !== undefined && (
            <p className="truncate text-sm text-kumo-subtle">About: <span className="text-kumo-default">{about}</span></p>
          )}
          <div className="flex flex-col gap-1.5">
            <TextField label="What went wrong?" autoFocus rows={4} disabled={busy} value={text} onValueChange={setText} invalid={over} />
            {trimmed.length >= COUNTER_FROM && (
              <p role="status" className={over ? 'text-sm text-kumo-danger' : 'text-sm text-kumo-subtle'}>
                {trimmed.length} of {MAX_ISSUE_REPORT_TEXT_LENGTH} characters{over && ': shorten your report to send it'}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-medium text-kumo-default">Priority</span>
            {busy
              ? <span className="text-sm text-kumo-default">{ISSUE_PRIORITY_NAMES[priority]}</span>
              : <Select aria-label="Priority" value={priority} onValueChange={setPriority}
                  options={ISSUE_REPORT_PRIORITIES.map((id) => ({ id, label: ISSUE_PRIORITY_NAMES[id] }))} />}
          </div>
          <div role="group" aria-labelledby="report-issue-images"
            className={dropping ? 'flex flex-col gap-2 rounded-2xl outline-2 outline-offset-4 outline-kumo-focus' : 'flex flex-col gap-2'}>
            <span id="report-issue-images" className="text-sm font-medium text-kumo-default">Images</span>
            <span className="text-sm text-kumo-subtle">Up to {MAX_ISSUE_REPORT_IMAGES}: PNG, JPEG or WebP. You can also paste or drop them here.</span>
            <div className="flex flex-wrap gap-2">
              {canCaptureTab() && (
                <Button ref={captureButton} type="button" icon={Camera01Icon} disabled={busy || images.full} onClick={() => void capture()}>
                  Capture this tab
                </Button>
              )}
              <Button ref={addButton} type="button" icon={ImageAdd01Icon} disabled={busy || images.full} onClick={() => fileInput.current?.click()}>Add images</Button>
              {/* Reached through the button above. */}
              <input ref={fileInput} type="file" aria-label="Images to attach" accept={REPORT_IMAGE_ACCEPT} multiple hidden
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  addFiles(files, document.activeElement === addButton.current)
                }} />
            </div>
            {images.adding && <p role="status" className="text-sm text-kumo-subtle">Preparing images…</p>}
            {images.images.length > 0 && (
              <ul aria-label="Attached images" className="flex flex-wrap gap-2">
                {images.images.map((image, index) => (
                  <li key={image.id} className="relative h-20 w-28 overflow-hidden rounded-xl bg-kumo-tint ring-1 ring-kumo-line">
                    <img src={image.previewUrl} alt={image.name} className="size-full object-cover" />
                    <span className="absolute top-1 right-1">
                      <Button
                        // A capture, or picked files, that fill the last place disable the button that
                        // had focus: the last picture's Remove takes it.
                        ref={(node: HTMLButtonElement | null) => {
                          if (node === null || !focusLastPreview.current || index !== MAX_ISSUE_REPORT_IMAGES - 1) return
                          focusLastPreview.current = false
                          const active = document.activeElement
                          if (active === null || active === document.body || active === captureButton.current || active === addButton.current) node.focus()
                        }}
                        type="button" icon={<Cancel01Icon weight="bold" />} aria-label={`Remove ${image.name}`} disabled={busy}
                        onClick={(event) => {
                          // The button goes with its preview: focus goes to the list's next one, or to Add images.
                          const item = event.currentTarget.closest('li')
                          const next = (item?.nextElementSibling ?? item?.previousElementSibling)?.querySelector<HTMLElement>('button')
                          flushSync(() => images.remove(image.id))
                          ;(next ?? addButton.current)?.focus()
                        }} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {problems.length > 0 && (
              <ul role="alert" className="flex flex-col gap-1 text-sm text-kumo-danger">
                {/* Two refused images can share a name and a reason: the index is the key. */}
                {problems.map((problem, index) => <li key={index}>{problem}</li>)}
              </ul>
            )}
          </div>
          {choices.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-medium text-kumo-default">Give admins access to</span>
                {/* What is being sent cannot be changed while it is sent. */}
                {busy
                  ? <span className="text-sm text-kumo-default">{ACCESS_NAMES[access]}</span>
                  : <Select aria-label="Give admins access to" value={access} onValueChange={setAccess}
                      options={choices.map((id) => ({ id, label: ACCESS_NAMES[id] }))} />}
              </div>
              <p className="text-sm text-kumo-subtle">
                Content for {GRANT_HOURS} hours, which you can end sooner in Issues. Everything an admin reads under it is recorded.
              </p>
            </div>
          )}
        </div>
        <footer className="flex flex-col gap-3 p-6">
          {phase.step === 'draft' && phase.problem && <Banner title={phase.problem} />}
          <div className="flex justify-end gap-2">
            <Dialog.Close render={(props) => <Button {...props} type="button" disabled={busy}>Cancel</Button>} />
            {/* Held while an image is prepared: the report would be sent without it. */}
            <Button ref={sendButton} type="submit" variant="primary" disabled={busy || trimmed === '' || over || images.adding || capturing}>
              {busy ? 'Sending…' : 'Send report'}
            </Button>
          </div>
        </footer>
      </form>
    </div>
  )
}

/**
 * Where a user files an issue report for the deployment's admins: what went wrong, a priority, up
 * to MAX_ISSUE_REPORT_IMAGES images (captured from the tab, picked, pasted or dropped), and
 * whether admins may read content to look into it. The report is filed first and stays filed: its
 * images and the grant follow, and whatever of them failed is named beside the confirmation,
 * which leads to Issues. It is not put away while the report is being sent.
 */
export const ReportIssueDialog = ({ open, onOpenChange, ...props }: ReportIssueDialogProps) => {
  const hiddenForCapture = useRef(false)
  // Set while the report is sent, which nothing may close.
  const [sending] = useState(() => ({ current: false }))
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A key press while the dialog is out of sight for a capture must not close it.
        if (!next && (hiddenForCapture.current || sending.current)) return
        onOpenChange(next)
      }}
    >
      <ReportIssueContent
        {...props}
        onSubmit={async (draft) => {
          sending.current = true
          try {
            return await props.onSubmit(draft)
          } finally {
            sending.current = false
          }
        }}
        hiddenForCapture={hiddenForCapture}
        onClose={() => onOpenChange(false)}
      />
    </Dialog>
  )
}
