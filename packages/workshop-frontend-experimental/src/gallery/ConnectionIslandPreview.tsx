import { useState, useSyncExternalStore } from 'react'
import { Tabs } from '@cloudflare/kumo'
import { Button, Switch } from '@gadgets/ui'
import { ConnectionIsland, type ConnectionIslandState } from '@/blocks/ConnectionIsland'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { Section } from './Section'

type Shown = 'hidden' | 'reconnecting' | 'long' | 'offline' | 'signed-out' | 'blocked' | 'signed-in' | 'reconnected' | 'finished' | 'approval' | 'long-title'

const TABS: Array<{ value: Shown; label: string }> = [
  { value: 'hidden', label: 'Hidden' },
  { value: 'reconnecting', label: 'Reconnecting' },
  { value: 'long', label: 'A long while' },
  { value: 'offline', label: 'Offline' },
  { value: 'signed-out', label: 'Signed out' },
  { value: 'blocked', label: 'Pop-up blocked' },
  { value: 'signed-in', label: 'Signed in' },
  { value: 'reconnected', label: 'Reconnected' },
  { value: 'finished', label: 'Task done' },
  { value: 'approval', label: 'Needs approval' },
  { value: 'long-title', label: 'A long title' },
]

const opened = () => {}

const stateOf = (shown: Shown, alarms: number): ConnectionIslandState | undefined => {
  switch (shown) {
    case 'hidden':
      return undefined
    case 'signed-out':
    case 'blocked':
      return { status: 'signedOut', blocked: shown === 'blocked', onSignIn: opened }
    case 'signed-in':
      return { status: 'reconnected', signedIn: true }
    case 'reconnected':
      return { status: 'reconnected' }
    case 'finished':
      return { status: 'notified', kind: 'finished', title: 'Weekly report', onOpen: opened }
    case 'approval':
      return { status: 'notified', kind: 'approval', title: 'Invoices', onOpen: opened }
    case 'long-title':
      return { status: 'notified', kind: 'finished', title: 'Create a new slideshow about the history of Paris', onOpen: opened }
    default:
      return { status: 'reconnecting', alarms, long: shown === 'long', offline: shown === 'offline' }
  }
}

/**
 * The island over the top of the window while the connection is made again: one, put in each
 * state from the tabs, so that what changes between them can be seen, and its opening and closing
 * from Hidden; then a live one played by the same rules as the app's, from the buttons.
 */
export const ConnectionIslandPreview = () => {
  const [notice] = useState(() => new ConnectionNotice())
  const state = useSyncExternalStore(notice.subscribe, notice.getSnapshot)
  const [down, setDown] = useState(false)
  const [offline, setOffline] = useState(false)
  const [signedOut, setSignedOut] = useState(false)
  const [blocked, setBlocked] = useState<string>()
  const [shown, setShown] = useState<Shown>('reconnecting')
  // Bumped for a fresh alarm, as something that could not be done would; none yet in each tab.
  const [alarms, setAlarms] = useState(0)
  const island = stateOf(shown, alarms)

  return (
    <>
      <Section title="ConnectionIsland (each state, from the tabs: thinking from the start while it reconnects or sad once it can’t, shaken by an alarm, and happy once back; signed out, with Sign in to a window beside the page, or what to do once the browser blocked it, then signed in; a task of the viewer’s done, happy, or waiting for their approval, with Open to its chat, a long title giving way; from Hidden it opens out of the top edge of the box, and goes back into it)">
        <div className="flex flex-wrap items-center gap-4">
          <Tabs size="sm" value={shown} onValueChange={(value) => {
              setShown(value as Shown)
              setAlarms(0)
            }} tabs={TABS} />
          <Button disabled={island?.status !== 'reconnecting'} onClick={() => setAlarms((current) => current + 1)}>Raise an alarm</Button>
        </div>
        {/* It opens out of a point this far above it, which is the box's top edge. */}
        <div className="flex h-24 w-full justify-center rounded-3xl pt-4 ring-1 ring-kumo-line">
          <ConnectionIsland state={island} onDismiss={() => setShown('hidden')} />
        </div>
      </Section>
      <Section title="ConnectionIsland, live (at the top of the window, by the app’s rules: said after a moment, put away by a swipe up or Escape, back with a shake when something can’t be done, then happy and away once back; signed out while it is lost, it says so, and signed in once back)">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => {
              if (down) notice.restored()
              else notice.lost()
              setDown(!down)
              setSignedOut(false)
              notice.setSignedOut(false)
              setBlocked(undefined)
            }}
          >
            {down ? 'Connection back' : 'Lose the connection'}
          </Button>
          <Button onClick={() => setBlocked(notice.blocked() ? 'Not sent: the island came back.' : 'Sent.')}>Send a message</Button>
          <Switch
            label="Offline"
            checked={offline}
            onCheckedChange={(next) => {
              setOffline(next)
              notice.setOffline(next)
            }}
          />
          <Switch
            label="Signed out"
            checked={signedOut}
            disabled={!down}
            onCheckedChange={(next) => {
              setSignedOut(next)
              notice.setSignedOut(next)
            }}
          />
          {blocked && <span role="status" className="text-sm text-kumo-subtle">{blocked}</span>}
        </div>
        <div className="pointer-events-none fixed inset-x-0 top-4 z-50 flex justify-center">
          <ConnectionIsland
            state={state.status === 'hidden' ? undefined : state.status === 'reconnecting' && state.signedOut ? { status: 'signedOut', blocked: false, onSignIn: opened } : state}
            onDismiss={notice.dismiss}
          />
        </div>
      </Section>
    </>
  )
}
