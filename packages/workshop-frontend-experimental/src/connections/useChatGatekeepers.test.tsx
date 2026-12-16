// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatGatekeeperInfo } from '@gadgets/workshop-shared/api'
import type { ChatSession } from '@/chat/ChatSession'
import { ChatSessions } from '@/chat/ChatSessions'
import { ChatSessionsContext } from '@/chat/ChatSessionsContext'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { WorkspacesContext, type WorkspacesContextValue } from '@/workspaces/WorkspacesContext'
import type { ChatGatekeeper } from './chatGatekeepers'
import { useChatGatekeepers } from './useChatGatekeepers'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const spec = { type: 'gatekeeper', vendorId: 'google-docs', typeUrlPattern: '' } as const

// A backend whose chat lists `listed` through the chat's session, whose old connections answer
// `describe()` when told to, and which counts the stubs it gave out that are still held. The
// session's own connection to the workspace is all it is read through: the API cannot open it.
// The session is connected at once, or, `connected` false, once told to (`connect`).
const backend = (listed: () => ChatGatekeeperInfo[], describes?: () => Promise<{ hasGadgetUi: boolean }>, connected = true) => {
  let held = 0
  const describing: Array<(draws: boolean) => void> = []
  const listChatGatekeepers = vi.fn<(chatId: number) => Promise<ChatGatekeeperInfo[]>>(async () => listed())
  const stub = <T extends object>(of: T) => {
    held++
    return { ...of, [Symbol.dispose]: () => void held-- }
  }
  const api = {
    listGatekeeperVendors: async () => [{ id: 'google-docs', description: { displayName: 'Google Docs' }, supportedResources: [] }],
  }
  const workspace = {
    listChatGatekeepers,
    getGatekeeperById: () => stub({ describe: describes ?? (() => new Promise<{ hasGadgetUi: boolean }>((resolve) => describing.push((draws) => resolve({ hasGadgetUi: draws })))) }),
  }
  let current = connected ? workspace : undefined
  const listeners = new Set<() => void>()
  const session = {
    workspace: () => current,
    subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)),
  }
  const sessions = new ChatSessions(() => session as unknown as ChatSession)
  // The session's connection to the workspace made, again, as another, and published.
  const connect = () => {
    current = { ...workspace }
    listeners.forEach((listener) => listener())
  }
  return { api, sessions, listChatGatekeepers, describing, held: () => held, connect }
}

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
  vi.useRealTimers()
})

const Harness = ({ workspaceId, revision, onValue }: { workspaceId: string; revision: string; onValue: (value: readonly ChatGatekeeper[] | undefined) => void }) => {
  onValue(useChatGatekeepers(workspaceId, 4, revision))
  return null
}

// What the hook gave last, across every render of the test.
const result: { latest?: readonly ChatGatekeeper[] } = {}
const keep = (value: readonly ChatGatekeeper[] | undefined) => {
  result.latest = value
}

// Renders the hook, or renders it again with what is given, as one mounted component.
const render = async ({ api, sessions }: { api: object; sessions: ChatSessions }, { role = 'build', revision = '', workspaceId = 'w1' }: { role?: string; revision?: string; workspaceId?: string } = {}) => {
  const session = { api, user: { type: 'user', id: 'u', name: 'U' }, userChanged: () => {}, reconnecting: false } as unknown as ApiSession
  const workspaces = { state: { status: 'ready', workspaces: [{ id: workspaceId, role }] } } as unknown as WorkspacesContextValue
  host ??= document.body.appendChild(document.createElement('div'))
  root ??= createRoot(host)
  await act(async () => root!.render(<ApiContext value={session}><WorkspacesContext value={workspaces}><ChatSessionsContext value={sessions}><Harness workspaceId={workspaceId} revision={revision} onValue={keep} /></ChatSessionsContext></WorkspacesContext></ApiContext>))
  return result
}

describe('useChatGatekeepers', () => {
  it('shows what is listed before an old connection says whether it draws, letting its stub go once it has', async () => {
    const chat = backend(() => [
      { id: 61, resourceTitle: 'Decisions', creationSpec: spec, hasGadgetUi: true },
      { id: 63, resourceTitle: 'Old doc', creationSpec: spec },
    ])
    const { describing, held } = chat
    const shown = await render(chat, { workspaceId: 'slow' })
    await act(async () => {})
    expect(shown.latest?.map(({ id, hasGadgetUi }) => [id, hasGadgetUi])).toEqual([[61, true], [63, undefined]])
    expect(shown.latest?.[0].service?.name).toBe('Google Docs')
    // Only the old connection's describing is still held.
    expect(describing).toHaveLength(1)
    expect(held()).toBe(1)
    await act(async () => describing[0](true))
    expect(shown.latest?.find(({ id }) => id === 63)?.hasGadgetUi).toBe(true)
    expect(held()).toBe(0)
  })

  it('lists again when what the chat shows of its connections changes, as a creation denied, and lets an old connection’s describing go once it is late', async () => {
    vi.useFakeTimers()
    let listed: ChatGatekeeperInfo[] = [{ id: 70, resourceTitle: 'Draft', creationSpec: spec, hasGadgetUi: true }, { id: 71, creationSpec: spec }]
    const chat = backend(() => listed)
    const { listChatGatekeepers, held } = chat
    const shown = await render(chat, { revision: 'a1p', workspaceId: 'late' })
    await act(async () => {})
    expect(shown.latest?.map(({ id }) => id)).toEqual([70, 71])
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(held()).toBe(0)
    listed = [{ id: 71, creationSpec: spec, hasGadgetUi: false }]
    await render(chat, { revision: 'a1d', workspaceId: 'late' })
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(listChatGatekeepers).toHaveBeenCalledTimes(2)
    expect(shown.latest?.map(({ id }) => id)).toEqual([71])
  })

  it('settles a chat that could never be listed as none, and an old connection that never said as not drawing, once each has been asked again', async () => {
    vi.useFakeTimers()
    const down = backend(() => {
      throw new Error('down')
    })
    const none = await render(down, { workspaceId: 'down' })
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(none.latest).toBeUndefined()
    // Each wait apart, as the effect that asks again runs once the last has been answered.
    for (const wait of [2_000, 8_000, 30_000]) await act(async () => vi.advanceTimersByTimeAsync(wait))
    expect(down.listChatGatekeepers).toHaveBeenCalledTimes(4)
    expect(none.latest).toEqual([])

    const broken = backend(() => [{ id: 80, creationSpec: spec }], () => Promise.reject(new Error('gone')))
    const old = await render(broken, { workspaceId: 'broken' })
    await act(async () => vi.advanceTimersByTimeAsync(1_000))
    expect(old.latest?.[0].hasGadgetUi).toBeUndefined()
    for (const wait of [2_000, 8_000, 30_000]) await act(async () => vi.advanceTimersByTimeAsync(wait))
    expect(old.latest?.[0].hasGadgetUi).toBe(false)
  })

  it('lists once the chat’s session is connected, and again over each connection it makes, the chat unchanged', async () => {
    const chat = backend(() => [{ id: 90, creationSpec: spec, hasGadgetUi: true }], undefined, false)
    const shown = await render(chat, { workspaceId: 'connecting' })
    await act(async () => {})
    expect(chat.listChatGatekeepers).not.toHaveBeenCalled()
    expect(shown.latest).toBeUndefined()
    await act(async () => chat.connect())
    expect(shown.latest?.map(({ id }) => id)).toEqual([90])
    await act(async () => chat.connect())
    expect(chat.listChatGatekeepers).toHaveBeenCalledTimes(2)
  })

  it('asks nothing for a workspace the viewer may only use', async () => {
    const chat = backend(() => [])
    const shown = await render(chat, { role: 'use', workspaceId: 'used' })
    expect(shown.latest).toEqual([])
    expect(chat.listChatGatekeepers).not.toHaveBeenCalled()
  })
})
