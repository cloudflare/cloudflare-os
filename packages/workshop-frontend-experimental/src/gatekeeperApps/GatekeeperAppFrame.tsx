import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import type { RpcStub } from 'capnweb'
import { isHexColor } from '@gadgets/workshop-shared/api'
import { NEXT_UI_FRAME_NAME } from '@gadgets/workshop-shared/feature-flags'
import type { GatekeeperUiFrame, GatekeeperUserSelectionReceiver } from '@gadgets/workshop-shared/gatekeeper'
import type { GatekeeperAppTheme } from '@gadgets/workshop-shared/theme'
import { useApi } from '@/rpc/ApiContext'
import { useServerConfig } from '@/rpc/serverConfig'
import type { AppWorkspaceTarget } from './appNavigation'
import { GatekeeperAppHost, type AppHostPage } from './GatekeeperAppHost'
import { GatekeeperAppSession } from './GatekeeperAppSession'
import { GatekeeperUserPicker } from './GatekeeperUserPicker'
import { UserPickers } from './UserPicker'

export type GatekeeperAppFrameProps = {
  /** The app's page and its gatekeeper's API for it, from `getGatekeeperApp()`. */
  frame: GatekeeperUiFrame
  gatekeeperId: string
  /** What it is called, which the frame and the person picker say. */
  title: string
  onOpenWorkspace: (target: AppWorkspaceTarget) => void
  /** Starts a chat with `prompt` in the composer. */
  onOpenPrompt: (prompt: string) => void
  /** The app's own path, after its address in the Workshop's: `/`, or where in it the user is. */
  path: string
  /** The app went to another path of its own, checked already, in place of this one where `replace` is set. */
  onNavigatePath: (path: string, replace: boolean) => Promise<void>
}

// How long one listing of the workspaces serves the titles the app looks up: it asks for a page of
// rows at a time, and could ask in a loop.
const WORKSPACE_TITLES_FOR = 10_000

// The app's theme, which `index.html` keeps on the root as it changes.
const subscribeMode = (onChange: () => void) => {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
  return () => observer.disconnect()
}
const readMode = () => (document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light')

/**
 * A gatekeeper's management app, filling what it is in: its page in a frame sandboxed with no
 * origin, which reaches only its gatekeeper, through what the Workshop relays to it
 * (`GatekeeperAppHost`), and the Workshop's own theme and accent colour, and the app's path in the
 * Workshop's address, as they change. For a dialog of its own it grows over the whole window, and
 * the person picker it may ask for opens over that.
 */
export const GatekeeperAppFrame = ({ frame, gatekeeperId, title, onOpenWorkspace, onOpenPrompt, path, onNavigatePath }: GatekeeperAppFrameProps) => {
  const { api } = useApi()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [overlay, setOverlay] = useState(false)
  const overlayRef = useRef(false)
  const [pickers] = useState(() => new UserPickers())
  const picker = useSyncExternalStore(pickers.subscribe, pickers.getSnapshot)
  const mode = useSyncExternalStore(subscribeMode, readMode)
  const accent = useServerConfig()?.accentColor
  const theme: GatekeeperAppTheme = { mode, accentColor: accent && isHexColor(accent) ? accent : null }

  // The latest render's, read by the host as it is asked: the path it starts at is the one there
  // is when the app's page connects, and each change after is given it (below).
  const latest = useRef({ api, theme, path, onOpenWorkspace, onOpenPrompt, onNavigatePath })
  latest.current = { api, theme, path, onOpenWorkspace, onOpenPrompt, onNavigatePath }
  // Counts each frame given, which keys the page: a new one is loaded for each, even where its HTML
  // is the same, since the app hands over its port only once, as its page loads. Held in an object:
  // the frame's API is a stub, which a state setter would take for an updater.
  const [loaded, setLoaded] = useState({ frame, key: 0 })
  if (loaded.frame !== frame) setLoaded({ frame, key: loaded.key + 1 })
  const session = useRef<GatekeeperAppSession>(undefined)

  useEffect(() => {
    const showOverlay = (next: boolean) => {
      if (overlayRef.current === next) return
      overlayRef.current = next
      setOverlay(next)
    }
    let titles: { at: number; titles: Promise<Map<string, string>> } | undefined
    const page: AppHostPage = {
      present: (active) => {
        // Put back already, as it often is when the app goes.
        if (!active && !overlayRef.current) return { rect: null, willResize: false }
        const before = iframeRef.current?.getBoundingClientRect()
        flushSync(() => showOverlay(active))
        const after = iframeRef.current?.getBoundingClientRect()
        const willResize = !!before && !!after && (before.width !== after.width || before.height !== after.height)
        // Where the page was, which the app holds its own to while it covers the window.
        const rect = active && before ? { left: before.left, top: before.top, width: before.width, height: before.height } : null
        return { rect, willResize }
      },
      openWorkspace: (target) => latest.current.onOpenWorkspace(target),
      openPrompt: (prompt) => latest.current.onOpenPrompt(prompt),
      resolveWorkspaceTitles: async (ids) => {
        if (!titles || Date.now() - titles.at >= WORKSPACE_TITLES_FOR) {
          const listing = {
            at: Date.now(),
            titles: latest.current.api.listWorkspaces().then((workspaces) => new Map(workspaces.map((workspace) => [workspace.id, workspace.title]))),
          }
          titles = listing
          // One that failed is asked again next time.
          listing.titles.catch(() => {
            if (titles === listing) titles = undefined
          })
        }
        const known = await titles.titles
        return ids.map((id) => known.get(id) ?? null)
      },
      openUserPicker: (receiver: RpcStub<GatekeeperUserSelectionReceiver>) => pickers.open(receiver),
      cancelUserPicker: () => pickers.cancel(),
      navigatePath: (to, replace) => latest.current.onNavigatePath(to, replace),
    }
    const next = new GatekeeperAppSession(
      () => iframeRef.current?.contentWindow,
      gatekeeperId,
      () => new GatekeeperAppHost(frame.ui, page, latest.current.theme, latest.current.path),
    )
    session.current = next
    window.addEventListener('message', next.receive)
    return () => {
      window.removeEventListener('message', next.receive)
      next.dispose()
      if (session.current === next) session.current = undefined
      showOverlay(false)
    }
    // A new frame, even with the same page, has a new API for it, and starts over.
  }, [frame, gatekeeperId, pickers])

  const { accentColor } = theme
  useEffect(() => {
    session.current?.updateTheme({ mode, accentColor })
  }, [mode, accentColor])
  useEffect(() => {
    session.current?.updatePath(path)
  }, [path])

  return (
    <>
      <iframe
        key={loaded.key}
        ref={iframeRef}
        srcDoc={frame.iframeHtml}
        // Tells an app that ships its old design beside its new one to draw the new one, as this UI is.
        name={NEXT_UI_FRAME_NAME}
        // Its own scripts, and the dialog its page asks before it is left with changes unsaved. No
        // origin, so it reaches nothing of the app's, and its page's policy lets it reach nothing else.
        sandbox="allow-scripts allow-modals"
        allow="clipboard-write"
        title={title}
        // Over everything but a dialog, which the person picker it may ask for is.
        className={overlay ? 'fixed inset-0 z-40 size-full border-0 bg-transparent' : 'block size-full border-0 bg-transparent'}
        style={{ colorScheme: mode }}
      />
      {picker && <GatekeeperUserPicker key={picker.id} picker={picker} gatekeeperId={gatekeeperId} appTitle={title} />}
    </>
  )
}
