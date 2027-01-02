import { Clock, LinkBreak, Lock, MagnifyingGlass, WarningCircle } from '@phosphor-icons/react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import {
  ACCESS_REQUEST_MESSAGE_MAX_LENGTH,
  getOpenWorkspaceErrorCode,
  OPEN_WORKSPACE_ERROR_CODES,
  type AccessRequest,
} from '@gadgets/workshop-shared/api'
import { WorkshopButton, WorkshopInputArea } from './WorkshopControls'

export type WorkspaceOpenFailureKind =
  'access-denied' | 'not-found' | 'link-not-found' | 'share-links-disabled' | 'unexpected'

const CONTENT = {
  'access-denied': {
    title: "You don't have access to this workspace",
    message: 'Ask the workspace owner to grant you access, then try again.',
    Icon: Lock,
    retryable: true,
  },
  'not-found': {
    title: 'Workspace not found',
    message: 'The link may be incorrect, or the workspace may have been deleted.',
    Icon: MagnifyingGlass,
    retryable: false,
  },
  // An address that names its workspace or gadget by a url id the server finds nothing for. One
  // made moments ago can be among them (see AuthenticatedApi.openGadget()), so this one retries.
  'link-not-found': {
    title: 'Nothing found at this link',
    message: 'It may be incorrect, or what it led to may have been deleted. A link made moments ago can take a little while to work: try again shortly.',
    Icon: MagnifyingGlass,
    retryable: true,
  },
  'share-links-disabled': {
    title: 'Share links are turned off for this workspace',
    message: 'Ask the workspace owner to add you directly, then try again.',
    Icon: LinkBreak,
    retryable: true,
  },
  unexpected: {
    title: "We couldn't load this workspace",
    message: 'Try again. If the problem continues, return to your workspaces.',
    Icon: WarningCircle,
    retryable: true,
  },
} as const

export function classifyWorkspaceOpenFailure(error: unknown): WorkspaceOpenFailureKind {
  switch (getOpenWorkspaceErrorCode(error)) {
    case OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied:
      return 'access-denied'
    case OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound:
      return 'not-found'
    case OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled:
      return 'share-links-disabled'
    default:
      return 'unexpected'
  }
}

/**
 * How a refused visitor asks for access to what they opened (see AuthenticatedApi.requestAccess()):
 * their pending request, read as the page shows, and the way to make or change it.
 */
export type WorkspaceAccessRequester = {
  /** What was opened: the workspace, or one gadget alone. */
  subject: 'workspace' | 'gadget'
  load: () => Promise<AccessRequest | null>
  send: (message: string | undefined) => Promise<AccessRequest>
}

type Props = {
  kind: WorkspaceOpenFailureKind
  onRetry: () => void
  onGoToWorkspaces: () => void
  /**
   * For `access-denied` and `share-links-disabled`: the way to ask for access, in place of being
   * told to ask the owner. Refused for a disabled share link, only the owner can let them in.
   */
  accessRequest?: WorkspaceAccessRequester
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default function WorkspaceOpenErrorPage({ kind, onRetry, onGoToWorkspaces, accessRequest }: Props) {
  const offered = kind === 'access-denied' || kind === 'share-links-disabled' ? accessRequest : undefined
  const ownerOnly = kind === 'share-links-disabled'
  // Their pending request: none (null), not yet read (undefined), not readable ('failed'), or
  // nothing at the address ('missing'), as for a gadget deleted since, which is then said as an
  // open that finds nothing is. One that can't be read is not taken for none: a blank request sent
  // over it would erase its message.
  const [request, setRequest] = useState<AccessRequest | null | 'failed' | 'missing'>()
  const [lookup, setLookup] = useState(0)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<string>()
  const titleId = useId()
  const descriptionId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!offered) return
    let left = false
    setRequest(undefined)
    offered.load().then(
      pending => { if (!left) setRequest(pending) },
      (error: unknown) => {
        if (left) return
        setRequest(getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? 'missing' : 'failed')
      },
    )
    return () => {
      left = true
    }
  }, [offered, lookup])

  const missing = request === 'missing'
  const asking = missing ? undefined : offered
  const shownKind = missing ? (offered?.subject === 'gadget' ? 'link-not-found' : 'not-found') : kind
  const lookupFailed = request === 'failed'
  const pending = asking !== undefined && request != null && request !== 'failed' && request !== 'missing'
  // Opening it again reads their request again too: still refused, it may have been denied meanwhile.
  const retry = () => {
    onRetry()
    if (offered) setLookup(n => n + 1)
  }
  const { title, message, Icon, retryable } = !asking ? CONTENT[shownKind]
    : pending
      ? {
          title: 'Access requested',
          message: ownerOnly
            ? 'The workspace owner can see your request and let you in.'
            : 'Workspace members can see your request and let you in.',
          Icon: Clock,
          retryable: true,
        }
      : {
          title: ownerOnly ? CONTENT[kind].title : `You don't have access to this ${asking.subject}`,
          message: lookupFailed ? 'Couldn’t check whether you already asked.'
            : ownerOnly ? 'Request access, and the workspace owner can let you in.'
            : 'Request access, and any workspace member can let you in.',
          Icon: ownerOnly ? CONTENT[kind].Icon : Lock,
          retryable: true,
        }

  const trimmed = draft.trim()
  const tooLong = trimmed.length > ACCESS_REQUEST_MESSAGE_MAX_LENGTH

  const edit = () => {
    setDraft(pending ? request.message ?? '' : '')
    setProblem(undefined)
    setEditing(true)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!asking || sending || tooLong) return
    setSending(true)
    setProblem(undefined)
    try {
      setRequest(await asking.send(trimmed || undefined))
      setEditing(false)
    } catch (error) {
      setProblem(getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound
        ? `This ${asking.subject} no longer exists.`
        : messageOf(error))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="flex min-h-full items-center justify-center bg-kumo-base px-6 py-12">
      <section
        aria-atomic="true"
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-live="polite"
        className="themed-compact-shadow w-full max-w-md rounded-2xl border border-kumo-line bg-kumo-base px-6 py-8 text-center"
      >
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-lg border border-kumo-line bg-kumo-tint text-kumo-subtle">
          <Icon aria-hidden="true" size={20} weight="bold" />
        </div>
        <h1
          id={titleId}
          ref={titleRef}
          tabIndex={-1}
          className="mt-5 text-[20px] leading-7 font-semibold tracking-[-0.35px] text-kumo-default outline-none"
        >
          {title}
        </h1>
        <p
          id={descriptionId}
          className="mt-2 text-[13px] leading-[18px] tracking-[-0.25px] text-kumo-subtle"
        >
          {message}
        </p>
        {pending && !editing && request.message && (
          <blockquote className="mt-4 border-l-2 border-kumo-line pl-3 text-left text-[13px] leading-[18px] whitespace-pre-wrap text-kumo-default">
            {request.message}
          </blockquote>
        )}
        {editing ? (
          <form noValidate onSubmit={submit} className="mt-6 flex flex-col gap-2 text-left">
            <WorkshopInputArea
              label="Message (optional)"
              rows={3}
              autoFocus
              value={draft}
              disabled={sending}
              variant={tooLong ? 'error' : 'default'}
              onValueChange={setDraft}
            />
            {tooLong && (
              <p role="status" className="text-[12px] text-kumo-danger">
                {trimmed.length} of {ACCESS_REQUEST_MESSAGE_MAX_LENGTH} characters: shorten it to send it
              </p>
            )}
            {problem && <p role="alert" className="text-[12px] text-kumo-danger">{problem}</p>}
            <div className="flex justify-end gap-2">
              <WorkshopButton type="button" className="!h-9" disabled={sending} onClick={() => setEditing(false)}>Cancel</WorkshopButton>
              <WorkshopButton tone="primary" type="submit" disabled={sending || tooLong}>
                {sending ? 'Sending…' : pending ? 'Save message' : 'Send request'}
              </WorkshopButton>
            </div>
          </form>
        ) : (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            <WorkshopButton
              tone={retryable ? 'secondary' : 'primary'}
              className="!h-9"
              onClick={onGoToWorkspaces}
            >
              Go to workspaces
            </WorkshopButton>
            {retryable && (
              <WorkshopButton tone={asking ? 'secondary' : 'primary'} className={asking ? '!h-9' : ''} onClick={retry}>
                Try again
              </WorkshopButton>
            )}
            {asking && lookupFailed && (
              <WorkshopButton tone="primary" className="!h-9" onClick={() => setLookup(n => n + 1)}>
                Check again
              </WorkshopButton>
            )}
            {asking && request !== undefined && !lookupFailed && (
              <WorkshopButton tone="primary" className="!h-9" onClick={edit}>
                {pending ? 'Edit message' : 'Request access'}
              </WorkshopButton>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
