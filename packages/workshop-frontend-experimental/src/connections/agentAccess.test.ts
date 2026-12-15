import { describe, expect, it } from 'vitest'
import { accessNameProblem, agentAccessChoices, agentEnv, type ConnectionGadget } from './agentAccess'
import type { WorkspaceConnection } from './workspaceConnections'

const GITHUB = { name: 'GitHub', logoUrl: '/github.svg' }
const GADGET: ConnectionGadget = {
  id: 7,
  title: 'Tip jar',
  bound: [
    { id: 3, name: 'REPO', title: 'cloudflare/gadgets', kind: 'service', service: GITHUB },
    { id: 5, name: 'LLM', title: 'Claude Haiku', kind: 'model' },
    { id: 6, name: 'TRIAGE', title: 'Triage', kind: 'agent' },
  ],
}
const CONNECTIONS: WorkspaceConnection[] = [
  { id: 3, title: 'cloudflare/gadgets', kind: 'service', vendorId: 'github', service: GITHUB },
  { id: 9, title: 'cloudflare/docs', kind: 'service', vendorId: 'github', service: GITHUB },
  { id: 10, title: 'Deployment admin', kind: 'admin' },
  { id: 11, title: 'Inbox', kind: 'agent', model: 'Claude Sonnet' },
]

describe('agentAccessChoices', () => {
  it('gives an agent made for a gadget the gadget and what it is bound to, by the names its code has them', () => {
    expect(agentAccessChoices({ gadget: GADGET })).toEqual([
      { id: 7, title: 'Tip jar', detail: 'This gadget', kind: 'app', given: true, name: 'GADGET' },
      { id: 3, title: 'cloudflare/gadgets', detail: 'GitHub', service: GITHUB, given: true, name: 'REPO' },
      { id: 5, title: 'Claude Haiku', detail: 'AI model', kind: 'model', given: true, name: 'LLM' },
      { id: 6, title: 'Triage', detail: 'Agent', kind: 'agent', given: true, name: 'TRIAGE' },
    ])
  })

  it('offers the rest of what the workspace has, left out until switched on, each once', () => {
    const choices = agentAccessChoices({ gadget: GADGET, connections: CONNECTIONS })
    expect(choices.map(({ id, given }) => [id, given ?? false])).toEqual([[7, true], [3, true], [5, true], [6, true], [9, false], [10, false], [11, false]])
    expect(choices.slice(4)).toEqual([
      { id: 9, title: 'cloudflare/docs', detail: 'GitHub', service: GITHUB, name: 'GITHUB' },
      { id: 10, title: 'Deployment admin', detail: 'This deployment’s admin settings, and writes it can ask for', kind: 'admin', name: 'ADMIN' },
      { id: 11, title: 'Inbox', detail: 'Agent · thinks with Claude Sonnet', kind: 'agent', name: 'AGENT' },
    ])
  })

  it('offers only what the workspace has where it is made for no gadget, with nothing given', () => {
    const choices = agentAccessChoices({ connections: CONNECTIONS })
    expect(choices.map(({ id }) => id)).toEqual([3, 9, 10, 11])
    expect(choices.some(({ given }) => given)).toBe(false)
  })

  it('starts each under a name none of the others has, nor the run’s own files', () => {
    const names = agentAccessChoices({
      gadget: { id: 7, bound: [{ id: 3, name: 'GITHUB', title: 'cloudflare/gadgets', kind: 'service' }] },
      connections: [
        { id: 9, title: 'cloudflare/docs', kind: 'service', vendorId: 'github' },
        { id: 12, title: 'cloudflare/site', kind: 'service', vendorId: 'github' },
        { id: 13, title: 'Files', kind: 'service', vendorId: 'git' },
        { id: 14, title: 'Odd', kind: 'service', vendorId: '9-lives' },
      ],
    }).map(({ name }) => name)
    expect(names).toEqual(['GADGET', 'GITHUB', 'GITHUB_2', 'GITHUB_3', 'GIT_2', 'CONNECTION'])
    expect(new Set(names).size).toBe(names.length)
  })

  // A gadget can hold a binding from before its name was reserved. The server refuses a new
  // agent that name, and the dialog shows the name to developers only.
  it('starts what a gadget knows by a reserved name under a free one', () => {
    const [, kept] = agentAccessChoices({ gadget: { id: 7, bound: [{ id: 3, name: 'EARLIER_MESSAGES', title: 'Notes', kind: 'service' }] } })
    expect(kept).toMatchObject({ id: 3, name: 'EARLIER_MESSAGES_2', given: true })
  })

  // The names are shown to developers only, so a name the gadget's code has for one thing must
  // not come to mean another.
  it('gives that free name to nothing the gadget already knows by it', () => {
    const names = agentAccessChoices({
      gadget: {
        id: 7,
        bound: [
          { id: 3, name: 'EARLIER_MESSAGES', title: 'Notes', kind: 'service' },
          { id: 4, name: 'EARLIER_MESSAGES_2', title: 'More notes', kind: 'service' },
        ],
      },
      connections: [{ id: 9, title: 'cloudflare/docs', kind: 'service', vendorId: 'earlier_messages_2' }],
    }).map(({ id, name }) => [id, name])
    expect(names).toEqual([[7, 'GADGET'], [3, 'EARLIER_MESSAGES_3'], [4, 'EARLIER_MESSAGES_2'], [9, 'EARLIER_MESSAGES_2_2']])
  })

  it('does not offer a gadget that still waits in a chat, which no agent can be given', () => {
    expect(agentAccessChoices({ gadget: { ...GADGET, pending: true } }).map(({ id }) => id)).toEqual([3, 5, 6])
  })

  it('calls a gadget with no title what it is', () => {
    expect(agentAccessChoices({ gadget: { id: 7 } })).toEqual([{ id: 7, title: 'This gadget', detail: 'This gadget', kind: 'app', given: true, name: 'GADGET' }])
  })
})

describe('accessNameProblem', () => {
  it('takes a name code can reach it by that nothing else given has', () => {
    expect(accessNameProblem('REPO', ['GADGET'])).toBeUndefined()
  })

  it('refuses one another has, a reserved one, and one that is no name', () => {
    expect(accessNameProblem('REPO', ['REPO'])).toBe('It already has env.REPO. Choose another name.')
    expect(accessNameProblem('GIT', [])).toMatch(/reserved/)
    expect(accessNameProblem('EARLIER_MESSAGES', [])).toMatch(/reserved/)
    expect(accessNameProblem('', [])).toBe('It needs a name.')
    expect(accessNameProblem('my-repo', [])).toMatch(/^Binding names must be JavaScript identifiers/)
  })
})

describe('agentEnv', () => {
  it('is each thing given, by the name its runs know it by', () => {
    expect(agentEnv([{ id: 7, name: 'GADGET' }, { id: 3, name: 'REPO' }])).toEqual({ GADGET: 7, REPO: 3 })
    expect(agentEnv([])).toEqual({})
  })
})
