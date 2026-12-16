/* eslint-disable react/react-in-jsx-scope */
// A chat over a made-up backend, as the app draws it: where the focus is once a question in the
// conversation has been answered.

import { RpcTarget } from 'capnweb'
import type { WorkspaceMetadataWithTimestamps, WorkspacesSubscriber } from '@gadgets/workshop-shared/api'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { OutputsFeedProvider } from '@/library/OutputsFeedProvider'
import { ApiContext } from '@/rpc/ApiContext'
import { ConnectionNotice } from '@/rpc/ConnectionNotice'
import { ConnectionNoticeContext } from '@/rpc/ConnectionNoticeContext'
import { PublicApiContext } from '@/rpc/PublicApiContext'
import { useLiveWorkspace } from '@/workspaces/useLiveWorkspace'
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

it('waits for an earlier connection capability check before auto-opening a later card in the same turn', async () => {
  const { session, publicApi, overseer } = createMockApi(SCENARIOS.find(({ id }) => id === 'resource-cards')!)
  const workspaceId = 'ws-capability-order-test'
  const deferredJira = Promise.withResolvers<void>()
  const renderedIds: number[] = []
  const baseOpen = session.api.openWorkspace.bind(session.api)
  const patchedApi = new Proxy(session.api, {
    get(target, prop, receiver) {
      if (prop === 'subscribeToWorkspaces') {
        return (subscriber: WorkspacesSubscriber) => {
          class RemappedSubscriber extends RpcTarget implements WorkspacesSubscriber {
            async snapshot(rows: WorkspaceMetadataWithTimestamps[]) {
              await subscriber.snapshot(rows.map((row) => ({ ...row, id: workspaceId })))
            }
            async updated(id: string, row: WorkspaceMetadataWithTimestamps | null) {
              await subscriber.updated(id === MOCK_WORKSPACE_ID ? workspaceId : id, row ? { ...row, id: workspaceId } : null)
            }
          }
          return target.subscribeToWorkspaces(new RemappedSubscriber())
        }
      }
      if (prop === 'openWorkspace') {
        return (id: string) => {
          const ws = baseOpen(id === workspaceId ? MOCK_WORKSPACE_ID : id)
          return new Proxy(ws, {
            get(wsTarget, wsProp, wsReceiver) {
              if (wsProp === 'getGatekeeperById') {
                return (gkId: number) => {
                  const gk = wsTarget.getGatekeeperById(gkId)
                  if (gkId !== 71) return gk
                  return new Proxy(gk, {
                    get(gkTarget, gkProp, gkReceiver) {
                      if (gkProp === 'describe') {
                        return async () => {
                          await deferredJira.promise
                          return gkTarget.describe()
                        }
                      }
                      const v: unknown = Reflect.get(gkTarget, gkProp, gkReceiver)
                      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(gkTarget) : v
                    },
                  })
                }
              }
              if (wsProp === 'renderActionCard') {
                return async (actionId: number) => {
                  renderedIds.push(actionId)
                  return wsTarget.renderActionCard(actionId)
                }
              }
              const v: unknown = Reflect.get(wsTarget, wsProp, wsReceiver)
              return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(wsTarget) : v
            },
          })
        }
      }
      const v: unknown = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
  const LiveChat = () => {
    useLiveWorkspace(workspaceId)
    return (
      <div className="flex h-dvh">
        <ChatPane workspaceId={workspaceId} chatId={0} onOpenWorkspace={() => {}} onDeleted={() => {}} />
      </div>
    )
  }
  root.render(
    <ConnectionNoticeContext value={new ConnectionNotice()}>
      <ApiContext value={{ ...session, api: patchedApi }}>
        <WorkspacesProvider>
          <ChatSessionsProvider>
            <OutputsFeedProvider>
              <PublicApiContext value={publicApi}>
                <LiveChat />
              </PublicApiContext>
            </OutputsFeedProvider>
          </ChatSessionsProvider>
        </WorkspacesProvider>
      </ApiContext>
    </ConnectionNoticeContext>,
  )
  overseer.player.play()

  // Gmail (73) and Calendar (74) settle while Jira (71) is still pending: their Preview toggles
  // appear, yet neither auto-opens or fetches `renderActionCard` while Jira is unanswered.
  await expect.poll(() =>
    [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Preview').length,
  SOON).toBeGreaterThanOrEqual(2)
  expect(container.querySelectorAll('iframe')).toHaveLength(0)
  expect(renderedIds).toEqual([])

  // Once Jira settles, only the first Jira card auto-opens.
  deferredJira.resolve()
  await expect.poll(() => container.querySelectorAll('iframe').length, SOON).toBe(1)
  expect(container.querySelector('iframe')?.title).toContain('Let people add gatekeepers')
})
