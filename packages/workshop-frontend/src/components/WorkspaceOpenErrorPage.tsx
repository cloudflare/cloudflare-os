import { LinkBreak, Lock, MagnifyingGlass, WarningCircle } from '@phosphor-icons/react'
import { useEffect, useId, useRef } from 'react'
import {
  getOpenWorkspaceErrorCode,
  OPEN_WORKSPACE_ERROR_CODES,
} from '@gadgets/workshop-shared/api'
import { WorkshopButton } from './WorkshopControls'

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

type Props = {
  kind: WorkspaceOpenFailureKind
  onRetry: () => void
  onGoToWorkspaces: () => void
}

export default function WorkspaceOpenErrorPage({ kind, onRetry, onGoToWorkspaces }: Props) {
  const { title, message, Icon, retryable } = CONTENT[kind]
  const titleId = useId()
  const descriptionId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    titleRef.current?.focus()
  }, [])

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
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          <WorkshopButton
            tone={retryable ? 'secondary' : 'primary'}
            className="!h-9"
            onClick={onGoToWorkspaces}
          >
            Go to workspaces
          </WorkshopButton>
          {retryable && (
            <WorkshopButton tone="primary" onClick={onRetry}>
              Try again
            </WorkshopButton>
          )}
        </div>
      </section>
    </div>
  )
}
