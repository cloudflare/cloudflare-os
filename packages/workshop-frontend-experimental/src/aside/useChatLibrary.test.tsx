// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatGatekeeper } from '@/connections/chatGatekeepers'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { useChatLibrary, type ChatLibrary } from './useChatLibrary'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mocks = vi.hoisted(() => ({
  gatekeepers: undefined as readonly ChatGatekeeper[] | undefined,
  workspaceConnections: vi.fn<(workspaceId: string, open: boolean, revision?: number | string) => WorkspaceConnection[] | undefined>((_, open) => (open ? [{ id: 9, title: 'Budget', kind: 'service' }] : undefined)),
}))

vi.mock('@/chat/useChatSession', () => ({ useChatOutline: () => ({ status: 'loading' }) }))
vi.mock('@/library/OutputsFeedContext', () => ({ useLibrary: () => ({ status: 'ready', outputs: [] }) }))
vi.mock('@/connections/useChatGatekeepers', () => ({ useChatGatekeepers: () => mocks.gatekeepers }))
vi.mock('@/connections/useWorkspaceConnections', () => ({ useWorkspaceConnections: mocks.workspaceConnections }))

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  mocks.workspaceConnections.mockClear()
})

// One component, rendered again with each read's arguments, as the app's frame is.
let args: Parameters<typeof useChatLibrary> = [undefined]
let library: ChatLibrary | undefined
const Probe = () => {
  library = useChatLibrary(...args)
  return null
}
const read = async (...next: Parameters<typeof useChatLibrary>) => {
  args = next
  root ??= createRoot(document.createElement('div'))
  await act(async () => root!.render(<Probe />))
  return library!
}

const DOC: ChatGatekeeper = { id: 4, title: 'Plan', items: [] }

// With no gadgets, the picker would otherwise say the library is empty while a Doc it lists is still being asked about.
it("reads the library beside a chat until each of its connections has said whether it draws", async () => {
  const chat = { workspaceId: 'w', chatId: 1 }
  mocks.gatekeepers = undefined
  expect((await read(chat)).reading).toBe(true)

  mocks.gatekeepers = [DOC]
  expect((await read(chat)).reading).toBe(true)

  mocks.gatekeepers = [{ ...DOC, hasGadgetUi: true }]
  const drawn = await read(chat)
  expect(drawn.reading).toBe(false)
  expect(drawn.items.map(({ title }) => title)).toEqual(['Plan'])

  mocks.gatekeepers = [{ ...DOC, hasGadgetUi: false }]
  expect(await read(chat)).toMatchObject({ reading: false, items: [] })
})

// Reading them asks every service of the workspace's, which the chat going on must not do again and again.
it("reads the workspace's connections only to describe one shown beside a chat that the chat's do not list", async () => {
  const chat = { workspaceId: 'w', chatId: 1 }
  const elsewhere = { kind: 'connection', gatekeeperId: 9 } as const
  mocks.gatekeepers = undefined
  await read(chat, elsewhere)
  mocks.gatekeepers = [{ ...DOC, hasGadgetUi: true }]
  await read(chat)
  await read(chat, { kind: 'connection', gatekeeperId: 4 })
  expect(mocks.workspaceConnections.mock.calls.some(([, open]) => open)).toBe(false)

  const shown = await read(chat, elsewhere)
  expect(mocks.workspaceConnections.mock.lastCall?.[1]).toBe(true)
  expect(shown.known.find(({ key }) => key === 'connection-9')?.title).toBe('Budget')
})

it("has read a workspace's own page once the library is read", async () => {
  mocks.gatekeepers = undefined
  expect((await read({ workspaceId: 'w' })).reading).toBe(false)
})
