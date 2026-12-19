import { describe, expect, it } from 'vitest'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { reachOf, type ChatReach } from '@/connections/useChatBindings'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { connectionItems, formatAsideRef, type AsideItem } from './asideItems'
import { chatsOwnKeys, libraryCount, listedConnections } from './useChatLibrary'

const doc = (id: number, url = 'https://docs.google.com/document/d/a'): WorkspaceConnection =>
  ({ id, title: 'Budget', kind: 'service', vendorId: 'google', url })
const agent: WorkspaceConnection = { id: 7, title: 'Triage', kind: 'agent' }
const admin: WorkspaceConnection = { id: 9, title: 'Deployment admin', kind: 'admin' }
const connections = [doc(1), doc(2), doc(3, 'https://docs.google.com/document/d/b'), agent, admin]

describe('listedConnections', () => {
  it('lists nothing until what the chat can reach is read', () => {
    expect(listedConnections({ items: [], connections, reach: undefined })).toEqual([])
  })

  it('lists only the services the chat can reach', () => {
    expect(listedConnections({ items: [], connections, reach: reachOf([3, 7, 9].map((target) => ({ target, inherited: true }))) }).map(({ id }) => id)).toEqual([3])
  })

  it('lists one resource reached through two connections once', () => {
    expect(listedConnections({ items: [], connections, reach: reachOf([1, 2].map((target) => ({ target, inherited: true }))) }).map(({ id }) => id)).toEqual([1])
  })

  it('leaves out one listed with the chat, and counts what it lists', () => {
    const items = connectionItems('w', [doc(3, 'https://docs.google.com/document/d/b')])
    const reach: ChatReach = reachOf([1, 3].map((target) => ({ target, inherited: true })))!
    const library = { items, connections, reach }
    expect(listedConnections(library).map(({ id }) => id)).toEqual([1])
    expect(libraryCount(library)).toBe(2)
  })
})

describe('chatsOwnKeys', () => {
  const worktree: AsideItem = { key: formatAsideRef({ kind: 'output', workpieceId: 4 }), title: 'Files', kind: 'output', output: { workspaceId: 'w', workpieceId: 4, type: 'worktree' } }
  const output = (workspaceId: string): OutputSummary => ({ workspaceId, workpieceId: 4, title: 'Board', workspaceTitle: 'Other', created: new Date(0), lastActive: new Date(0) })

  it("keeps a chat's worktree its own though another workspace has an output of the same id", () => {
    expect(chatsOwnKeys([worktree], [output('elsewhere')], 'w')).toEqual(new Set([worktree.key]))
  })

  it('leaves out what its own workspace has kept', () => {
    expect(chatsOwnKeys([worktree], [output('w')], 'w')).toEqual(new Set())
  })
})
