import { useCallback, useEffect, useRef, useState } from 'react'
import { RpcStub, RpcTarget } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  createAccessConfirmationError,
  getAccessConfirmationErrorCode,
  isUrlId,
  type AuthenticatedApi,
  type WorkspaceMetadata,
  type ObserverAccountChoice,
  type ObserverBindingNeed,
  type ObserverConfigCallback,
  type Overseer,
} from '@gadgets/workshop-shared/api'
import { reportIssue } from './errorReporting'
import { classifyRpcError } from './rpcErrors'
import { linkActionLog } from './useActions'
import { useDocumentTitle } from './useDocumentTitle'
import { rememberWorkspaceUrlId, workspaceIdOf } from './workspaceUrlIds'
import {
  classifyWorkspaceOpenFailure,
  type WorkspaceOpenFailureKind,
} from './components/WorkspaceOpenErrorPage'

const REOPEN_BACKOFF_MS = 1_000
const REOPEN_MAX_BACKOFF_MS = 60_000
const REOPEN_RETRIES_BEFORE_REPORT = 2

export type WorkspaceLoadError =
  | { kind: 'open'; failure: WorkspaceOpenFailureKind }
  | { kind: 'message'; message: string }

type ObserverConfigState = {
  needs: ObserverBindingNeed[]
  // What is being opened: the workspace, or one gadget of it.
  subject: 'workspace' | 'gadget'
  resolve: (choices: ObserverAccountChoice[]) => void
  reject: (error: unknown) => void
}

class ObserverConfigTarget extends RpcTarget implements ObserverConfigCallback {
  #request: (needs: ObserverBindingNeed[]) => Promise<ObserverAccountChoice[]>

  constructor(request: (needs: ObserverBindingNeed[]) => Promise<ObserverAccountChoice[]>) {
    super()
    this.#request = request
  }

  configure(needs: ObserverBindingNeed[]): Promise<ObserverAccountChoice[]> {
    return this.#request(needs)
  }
}

/**
 * What to tell someone whom observer verification kept out of a workspace or gadget, or null when
 * opening it failed for another reason.
 */
export function observerOpenFailureMessage(caught: unknown, subject: 'workspace' | 'gadget'): string | null {
  const message = caught instanceof Error ? caught.message : ''
  if (getAccessConfirmationErrorCode(caught) === ACCESS_CONFIRMATION_ERROR_CODES.cancelled) {
    return `To open this ${subject}, you must choose connected accounts for the services it uses.`
  }
  if (message.includes('permitted to observe') ||
      message.includes('no longer connected') ||
      message.includes('connect an account for every service')) {
    return message
  }
  return null
}

/**
 * What to open: a workspace, named as its address names it, by its id or its url id (see
 * workspaceUrlIds.ts), or one gadget alone, by its url id (see AuthenticatedApi.openGadget()).
 */
export type WorkspaceOpenTarget = { workspace: string } | { gadget: string }

type Options = {
  target: WorkspaceOpenTarget | undefined
  authenticatedApi: RpcStub<AuthenticatedApi>
  onMetadata: (metadata: WorkspaceMetadata) => void
  onShareKeyConsumed: () => void
  onInvalidShareKey: () => void
}

export function useWorkspaceOpen({
  target: wanted,
  authenticatedApi,
  onMetadata,
  onShareKeyConsumed,
  onInvalidShareKey,
}: Options) {
  const linked = wanted !== undefined && 'gadget' in wanted
  const named = wanted === undefined ? undefined : 'gadget' in wanted ? wanted.gadget : wanted.workspace
  // The name the workspace or gadget in the address was opened by. The address coming to name
  // the same workspace its other way, as it does once the session says its url id, is no reason
  // to open it again. A gadget's url id names no workspace, so a link is never so renamed.
  const [openedBy, setOpenedBy] = useState(named)
  // The workspace the session opened for `target` turned out to be of, and the url id it goes by
  // where the session said it.
  const [session, setSession] = useState<{ target: string; workspaceId: string; urlId?: string }>()
  // The workspace `name` names: as the open session says of itself, which holds once this browser
  // has forgotten it (another tab trimmed it, or signed out), else as this browser knows.
  const workspaceOf = (name: string) =>
    session !== undefined && session.target === openedBy &&
    (name === session.workspaceId || name === session.urlId)
      ? session.workspaceId
      : workspaceIdOf(name)
  const renamed = named !== undefined && openedBy !== undefined && named !== openedBy &&
    workspaceOf(named) !== undefined && workspaceOf(named) === workspaceOf(openedBy)
  if (named !== openedBy && !renamed) setOpenedBy(named)
  const target = renamed ? openedBy : named
  const [overseer, setOverseer] = useState<{ stub: RpcStub<Overseer> } | null>(null)
  const [metadata, setMetadata] = useState<WorkspaceMetadata | null>(null)
  const [error, setError] = useState<WorkspaceLoadError | null>(null)
  const [connectionLost, setConnectionLost] = useState(false)
  const [observerConfig, setObserverConfig] = useState<ObserverConfigState | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const openWorkspaceIdRef = useRef<string | undefined>(undefined)
  const reopenFailuresRef = useRef(0)
  const pendingObserverRef = useRef<ObserverConfigState | null>(null)
  // A share link's key, taken from the address as the page opened, with what it was to open: kept,
  // there and here, until the server has answered for it, so that an open that reached no
  // workspace (a url id it found nothing for yet) is tried again with it, by Try again or by
  // reloading the page.
  const shareKeyRef = useRef<{ target: string; key: string } | undefined>(undefined)
  const callbacksRef = useRef({ onMetadata, onShareKeyConsumed, onInvalidShareKey })
  callbacksRef.current = { onMetadata, onShareKeyConsumed, onInvalidShareKey }

  useDocumentTitle(error ? '' : metadata?.title)

  // A callback routing the overseer's account prompts to the picker until `signal` aborts. Gadget
  // opens need one each, as a `subject: 'gadget'`, since a collaborator given individual gadgets is
  // verified per gadget. One prompt shows at a time: a newer one supersedes an unanswered one, whose
  // open then fails rather than holding the collaborator's admission open. Stable, as each gadget
  // open depends on it.
  const createObserverConfigCallback = useCallback((signal: AbortSignal, subject: ObserverConfigState['subject']) =>
    new RpcStub<ObserverConfigCallback>(new ObserverConfigTarget(needs =>
      new Promise<ObserverAccountChoice[]>((resolve, reject) => {
        if (signal.aborted) {
          reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
          return
        }
        const settle = (finish: () => void) => {
          signal.removeEventListener('abort', onAbort)
          if (pendingObserverRef.current === request) {
            pendingObserverRef.current = null
            setObserverConfig(null)
          }
          finish()
        }
        const request: ObserverConfigState = {
          needs,
          subject,
          resolve: choices => settle(() => resolve(choices)),
          reject: observerError => settle(() => reject(observerError)),
        }
        const onAbort = () => request.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
        signal.addEventListener('abort', onAbort)
        pendingObserverRef.current?.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
        pendingObserverRef.current = request
        setObserverConfig(request)
      }))), [])

  useEffect(() => {
    let overseerStub: RpcStub<Overseer> | null = null
    let metadataSubscription: RpcStub<{}> | null = null
    let configureObservers: RpcStub<ObserverConfigCallback> | null = null
    let cancelled = false
    let reopenTimer: ReturnType<typeof setTimeout> | undefined
    const abort = new AbortController()
    const hadOpenWorkspace = target !== undefined && openWorkspaceIdRef.current === target

    const disposeAttempt = () => {
      metadataSubscription?.[Symbol.dispose]()
      overseerStub?.[Symbol.dispose]()
      configureObservers?.[Symbol.dispose]()
      metadataSubscription = null
      overseerStub = null
      configureObservers = null
    }
    // The key is used up: it leaves the address, unless something has taken it from there already.
    const consumeShareKey = () => {
      shareKeyRef.current = undefined
      if (window.location.hash.startsWith('#share=')) callbacksRef.current.onShareKeyConsumed()
    }

    const showTerminalError = (nextError: WorkspaceLoadError) => {
      disposeAttempt()
      openWorkspaceIdRef.current = undefined
      setOverseer(null)
      setMetadata(null)
      setConnectionLost(false)
      setError(nextError)
    }

    const load = async () => {
      if (!target) {
        showTerminalError({ kind: 'open', failure: 'not-found' })
        return
      }
      if (!hadOpenWorkspace) setError(null)

      try {
        const hash = window.location.hash
        if (hash.startsWith('#share=')) shareKeyRef.current = { target, key: hash.slice('#share='.length) }
        const shareKey = shareKeyRef.current?.target === target ? shareKeyRef.current.key : undefined

        if (linked) {
          overseerStub = authenticatedApi.openGadget(target, shareKey)
        } else {
          configureObservers = createObserverConfigCallback(abort.signal, 'workspace')
          overseerStub = authenticatedApi.openWorkspace(target, shareKey, configureObservers)
        }
        linkActionLog(overseerStub, target)
        setOverseer({ stub: overseerStub })

        const resolvedSubscription = await overseerStub.subscribeToMetadata((nextMetadata) => {
          if (cancelled) return
          // A session that builds says the workspace's url id, and one opened by a url id shows
          // which workspace that stands for.
          const urlId = nextMetadata.urlId ?? (!linked && isUrlId(target) ? target : undefined)
          if (urlId !== undefined) rememberWorkspaceUrlId(nextMetadata.id, urlId)
          setSession(previous => previous?.target === target && previous.workspaceId === nextMetadata.id &&
            previous.urlId === urlId ? previous : { target, workspaceId: nextMetadata.id, urlId })
          setMetadata(nextMetadata)
          callbacksRef.current.onMetadata(nextMetadata)
        })
        if (cancelled) {
          resolvedSubscription[Symbol.dispose]()
          return
        }
        metadataSubscription = resolvedSubscription

        openWorkspaceIdRef.current = target
        consumeShareKey()
        reopenFailuresRef.current = 0
        setError(null)
        if (connectionLost) setConnectionLost(false)
      } catch (caught) {
        if (cancelled) return
        console.error('Failed to load gadget:', caught)

        // TODO: Give invalid-share-key and observer failures stable codes so this remaining legacy
        // message classification can be removed.
        const message = caught instanceof Error ? caught.message : ''
        const invalidShareKey = message.includes('Invalid or expired share key')
        if (invalidShareKey) callbacksRef.current.onInvalidShareKey()
        const failure = classifyWorkspaceOpenFailure(caught)
        // A url id the server finds nothing for may be one just made (see openGadget()).
        const unfound = failure === 'not-found' && isUrlId(target)
        const observerFailure = observerOpenFailureMessage(caught, 'workspace')
        // The share key is used up by an answer about it: its own refusal, or any the workspace
        // gives once it has taken it. A failure that says nothing of it, as when the server could
        // not be asked or found nothing for a url id yet, leaves it for the next try.
        if (invalidShareKey || observerFailure !== null || (failure !== 'unexpected' && !unfound)) {
          consumeShareKey()
        }
        if (observerFailure !== null) {
          showTerminalError({ kind: 'message', message: observerFailure })
        } else {
          if (unfound) {
            showTerminalError({ kind: 'open', failure: 'link-not-found' })
          } else if (failure !== 'unexpected') {
            showTerminalError({ kind: 'open', failure })
          } else if (!hadOpenWorkspace) {
            reportIssue('gadget.load', caught, { gadgetId: target })
            showTerminalError({ kind: 'open', failure })
          } else {
            if (!connectionLost) setConnectionLost(true)
            // On a live connection nothing else replaces the stub that failed to reopen.
            // A socket that dropped mid-reopen is the connection manager's to recover, so it does
            // not count. Only a failure two retries have not cured is reported, and an expired
            // session never is.
            const errorClass = classifyRpcError(caught)
            const failures = errorClass === 'connection' ? 0 : reopenFailuresRef.current++
            if (failures === REOPEN_RETRIES_BEFORE_REPORT && errorClass !== 'auth') {
              reportIssue('gadget.reopen', caught, { severity: 'warning', gadgetId: target })
            }
            const backoff = Math.min(REOPEN_BACKOFF_MS * 2 ** failures, REOPEN_MAX_BACKOFF_MS)
            reopenTimer = setTimeout(
              () => setReloadNonce(value => value + 1), backoff * (0.85 + 0.3 * Math.random()))
          }
        }
      }
    }

    void load()
    return () => {
      cancelled = true
      clearTimeout(reopenTimer)
      abort.abort()
      disposeAttempt()
    }
  }, [target, linked, authenticatedApi, reloadNonce, createObserverConfigCallback])

  return {
    overseer,
    metadata,
    // The id of the workspace the session is of, once it has said: what a link to one gadget, or
    // an address with a url id not seen before, doesn't say.
    workspaceId: session !== undefined && session.target === target ? session.workspaceId : undefined,
    error,
    connectionLost,
    observerConfig,
    createObserverConfigCallback,
    retry() {
      setError(null)
      setReloadNonce(value => value + 1)
    },
    cancelObserverConfig() {
      observerConfig?.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled))
    },
    updateTitle(title: string) {
      setMetadata(previous => previous ? { ...previous, title } : null)
    },
  }
}
