/* eslint-disable react/react-in-jsx-scope */
// A chat over a made-up backend, as the app draws it: where the focus is once a question in the
// conversation has been answered.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'
import { ApiContext } from '@/rpc/ApiContext'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { ConnectionNoticeContext } from '@/rpc/ConnectionNoticeContext'
import { PublicApiContext } from '@/rpc/PublicApiContext'
import { WorkspacesProvider } from '@/workspaces/WorkspacesProvider'
import { ChatPane } from './ChatPane'
import { ChatSessionsProvider } from './ChatSessionsProvider'
import { createMockApi, MOCK_WORKSPACE_ID } from './mock/mockApi'
import { SCENARIOS } from './mock/scenarios'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const render = (scenario: string) => {
  const { session, publicApi, overseer } = createMockApi(SCENARIOS.find(({ id }) => id === scenario)!)
  root.render(
    <ConnectionNoticeContext value={new ConnectionNotice()}>
      <ApiContext value={session}>
        <WorkspacesProvider>
          <ChatSessionsProvider>
            <OutputsFeedProvider>
              <PublicApiContext value={publicApi}>
                {/* The room the app gives a chat: its layout fills what it is in. */}
                <div className="flex h-dvh">
                  <ChatPane workspaceId={MOCK_WORKSPACE_ID} chatId={0} onOpenWorkspace={() => {}} onDeleted={() => {}} />
                </div>
              </PublicApiContext>
            </OutputsFeedProvider>
          </ChatSessionsProvider>
        </WorkspacesProvider>
      </ApiContext>
    </ConnectionNoticeContext>,
  )
  overseer.player.play()
}

const field = () => container.querySelector<HTMLElement>('[aria-label="Message"]')
const button = (name: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name)
// The whole page is drawn over a backend that answers in its own time, so it is given longer than a block is.
const SOON = { timeout: 10_000 }

it.each(['Approve', 'Deny'])('puts the cursor in the draft once an action is answered with %s', async (answer) => {
  render('approval')
  await expect.poll(() => button(answer), SOON).toBeDefined()
  // The click itself takes the focus to the button, wherever it was.
  await userEvent.click(button(answer)!)
  expect(document.activeElement).toBe(field())
})
