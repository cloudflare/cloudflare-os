import { describe, expect, it } from 'vitest'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { agentEditRows } from './agentEdit'

const INBOX = { id: 7, title: 'Inbox', bindingName: 'DRAFTER' }
const TRIAGE = { id: 9, title: 'Triage', bindingName: 'DRAFTER' }
const GMAIL: WorkspaceConnection = { id: 20, title: 'ada@example.com', kind: 'service', vendorId: 'gmail' }
const DOCS: WorkspaceConnection = { id: 21, title: 'Platform decisions', kind: 'service', vendorId: 'google-docs' }
const ITSELF: WorkspaceConnection = { id: 41, title: 'Drafter', kind: 'agent' }
const OTHER: WorkspaceConnection = { id: 42, title: 'Refine', kind: 'agent' }

describe('agentEditRows', () => {
  it('lists what the agent is given now, on, then what it could be: the gadgets that start it and the rest of the workspace’s, off', () => {
    const spawner = { id: 41, env: [{ name: 'MAIL', target: 20, targetTitle: 'ada@example.com' }] }
    expect(agentEditRows(spawner, [INBOX], [GMAIL, DOCS, ITSELF, OTHER])).toEqual([
      { target: 20, targetTitle: 'ada@example.com', name: 'MAIL', enabled: true },
      { target: 7, targetTitle: 'Inbox', name: 'GADGET', enabled: false },
      { target: 21, targetTitle: 'Platform decisions', name: 'GOOGLE_DOCS', enabled: false },
      { target: 42, targetTitle: 'Refine', name: 'AGENT', enabled: false },
    ])
  })

  it('edited beside a gadget, offers that gadget and what it is bound to first, then the rest of the workspace’s', () => {
    const spawner = { id: 41, env: [{ name: 'MAIL', target: 20, targetTitle: 'ada@example.com' }] }
    const bound = (target: number, name: string, more: object = {}) => ({ name, target, kind: 'service' as const, resourceTitle: name.toLowerCase(), ...more }) as never
    const bindings = [bound(41, 'DRAFTER'), bound(21, 'DOCS'), bound(50, 'DRAFT', { chatId: 3 })]
    expect(agentEditRows(spawner, [], [GMAIL, DOCS, OTHER], { gadget: { id: 7, title: 'Inbox' }, bindings }).map(({ target, name, enabled }) => [target, name, enabled])).toEqual([
      [20, 'MAIL', true],
      [7, 'GADGET', false],
      [21, 'DOCS', false],
      [42, 'AGENT', false],
    ])
  })

  it('offers each thing once, under a name nothing else has, and never GIT', () => {
    const spawner = { id: 41, env: [{ name: 'GADGET', target: 7, targetTitle: 'Inbox' }, { name: 'GMAIL', target: 30, targetTitle: 'Old mailbox' }] }
    const git: WorkspaceConnection = { id: 22, title: 'Repo', kind: 'service', vendorId: 'git' }
    expect(agentEditRows(spawner, [INBOX, TRIAGE], [GMAIL, git]).map(({ target, name, enabled }) => [target, name, enabled])).toEqual([
      [7, 'GADGET', true],
      [30, 'GMAIL', true],
      [9, 'GADGET_2', false],
      [20, 'GMAIL_2', false],
      [22, 'GIT_2', false],
    ])
  })

  it('keeps what still waits in a chat as it is, and is only what it has where the workspace has nothing else', () => {
    expect(agentEditRows({ id: 41, env: [{ name: 'NOTES', target: 21, targetTitle: 'Notes', chatId: 3 }] }, [], [ITSELF])).toEqual([
      { target: 21, targetTitle: 'Notes', name: 'NOTES', enabled: true, pending: true },
    ])
    expect(agentEditRows({ id: 41 }, [], [])).toEqual([])
  })
})
