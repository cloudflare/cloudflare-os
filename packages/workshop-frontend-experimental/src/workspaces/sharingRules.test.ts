import { describe, expect, it } from 'vitest'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import type {
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorGrantInfo,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import {
  appliesTo,
  covers,
  gadgetLinkOfPath,
  grantOf,
  holdsOnlyView,
  howAdmitted,
  inviteRefusal,
  linkTargetOf,
  listed,
  sharedPage,
  type ShareTarget,
  shareStanding,
  protectedResources,
  resourceTree,
  type ResourceTreeEntry,
  shareKeyOf,
  workspaceOfPath,
} from './sharingRules'

const person = (id: string, name = id): AiChatAuthorInfo => ({ type: 'user', id, name })
const invited = (grant: CollaboratorGrant, invitedBy: string): CollaboratorGrantInfo => ({ grant, via: 'invite', invitedBy, created: new Date(0) })
const byLink = (grant: CollaboratorGrant): CollaboratorGrantInfo => ({ grant, via: 'link', created: new Date(0) })
const BUILD: CollaboratorAccess = { role: 'build' }
const uses = (...gadgetIds: number[]): CollaboratorAccess => ({ role: 'use', gadgetIds })
const collaborator = (id: string, access: CollaboratorAccess = BUILD, grants: CollaboratorGrantInfo[] = [invited('workspace', 'ada')]): CollaboratorInfo => ({ profile: person(id), grants, access })
const WHOLE: ShareTarget = { kind: 'workspace' }
const URL_ID = '0123456789abcdef'
const gadget = (gadgetId: number, title = 'Budget'): ShareTarget => ({ kind: 'gadget', gadgetId, title })
const metadata = (change: Partial<WorkspaceMetadata> = {}): WorkspaceMetadata => ({ id: 'ws', title: 'Engineering', ...change })
const ada = person('ada', 'Ada Lovelace')

describe('shareStanding', () => {
  it('takes the viewer to own a workspace whose metadata names no owner', () => {
    expect(shareStanding(metadata(), ada)).toEqual({ owner: ada, isOwner: true, canShare: true, canManage: true, ownerOnly: false })
  })

  it('lets someone who can edit share until only the owner may', () => {
    const owned = { owner: person('grace'), role: 'build' as const }
    expect(shareStanding(metadata(owned), ada).canShare).toBe(true)
    expect(shareStanding(metadata({ ...owned, ownerInvitesOnly: true }), ada).canShare).toBe(false)
    expect(shareStanding(metadata({ ownerInvitesOnly: true }), ada).canShare).toBe(true)
  })

  it('lets anyone who can edit change or take away access, even once only the owner may invite', () => {
    expect(shareStanding(metadata({ owner: person('grace'), role: 'build', ownerInvitesOnly: true }), ada).canManage).toBe(true)
  })

  it('never lets someone who can only use it share, or change who has it', () => {
    const standing = shareStanding(metadata({ owner: person('grace'), role: 'use' }), ada)
    expect(standing.canShare).toBe(false)
    expect(standing.canManage).toBe(false)
  })
})

describe('access', () => {
  it('grants the whole workspace, or one gadget', () => {
    expect(grantOf(WHOLE)).toBe('workspace')
    expect(grantOf(gadget(3))).toEqual({ gadgetId: 3 })
  })

  it('grants a gadget to view only where asked, and a workspace never', () => {
    expect(grantOf(gadget(3), 'view')).toEqual({ gadgetId: 3, mode: 'view' })
    expect(grantOf(WHOLE, 'view')).toBe('workspace')
  })

  it('takes someone to view only the gadgets named as viewed, and whoever edits none', () => {
    expect(holdsOnlyView({ role: 'use', gadgetIds: [3], viewOnly: [3] }, 3)).toBe(true)
    expect(holdsOnlyView({ role: 'use', gadgetIds: [3, 4], viewOnly: [4] }, 3)).toBe(false)
    expect(holdsOnlyView(uses(3), 3)).toBe(false)
    expect(holdsOnlyView(BUILD, 3)).toBe(false)
  })

  it('takes editing to cover everything, and using only the gadgets it names', () => {
    expect(covers(BUILD, gadget(3))).toBe(true)
    expect(covers(uses(3), gadget(3))).toBe(true)
    expect(covers(uses(4), gadget(3))).toBe(false)
    expect(covers(uses(3), WHOLE)).toBe(false)
  })
})

describe('howAdmitted', () => {
  const names = new Map([['grace', 'Grace Hopper']])

  it('names who invited them to what is shared, the viewer as you', () => {
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'grace')]), WHOLE, names, 'ada')).toBe('Invited by Grace Hopper')
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'ADA')]), WHOLE, names, 'ada')).toBe('Invited by you')
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'edsger')]), WHOLE, names, 'ada')).toBe('Invited by edsger')
  })

  it('says the link let them in, or both', () => {
    expect(howAdmitted(collaborator('alan', uses(3), [byLink({ gadgetId: 3 })]), gadget(3), names, 'ada')).toBe('By the link')
    expect(howAdmitted(collaborator('alan', uses(3), [invited({ gadgetId: 3, mode: 'view' }, 'grace'), byLink({ gadgetId: 3 })]), gadget(3), names, 'ada'))
      .toBe('Invited by Grace Hopper, and by the link')
  })

  it('says nothing of their grants of anything else', () => {
    const alan = collaborator('alan', uses(3, 4), [invited({ gadgetId: 4 }, 'grace'), byLink('workspace')])
    expect(howAdmitted(alan, gadget(3), names, 'ada')).toBeUndefined()
    expect(howAdmitted(alan, gadget(4), names, 'ada')).toBe('Invited by Grace Hopper')
  })
})

describe('inviteRefusal', () => {
  const people = [collaborator('grace'), collaborator('alan', uses(3))]

  it('says why an invite would change nothing', () => {
    expect(inviteRefusal('ADA', WHOLE, ada, people)).toBe('Ada Lovelace owns this workspace.')
    expect(inviteRefusal('grace', gadget(3), ada, people)).toBe('grace is already a member of this workspace.')
    expect(inviteRefusal('alan', gadget(3), ada, people)).toBe('alan can already use Budget.')
  })

  it('lets someone who uses a gadget be let edit, or use another, and anyone new in', () => {
    expect(inviteRefusal('alan', WHOLE, ada, people)).toBeUndefined()
    expect(inviteRefusal('alan', gadget(4), ada, people)).toBeUndefined()
    expect(inviteRefusal('barbara', gadget(3), ada, people)).toBeUndefined()
  })

  it('lets someone who only views a gadget be let use it, and whoever uses it not be given less', () => {
    const viewers = [collaborator('alan', uses(3)), collaborator('edsger', { role: 'use', gadgetIds: [3], viewOnly: [3] })]
    expect(inviteRefusal('edsger', gadget(3), ada, viewers)).toBeUndefined()
    expect(inviteRefusal('edsger', gadget(3), ada, viewers, 'view')).toBe('edsger can already view Budget.')
    expect(inviteRefusal('alan', gadget(3), ada, viewers, 'view')).toBe('alan can already use Budget.')
  })
})

describe('links', () => {
  it('reads the key an old shared link carries in its fragment', () => {
    expect(shareKeyOf('#share=k3y')).toBe('k3y')
    expect(shareKeyOf('#share=')).toBeUndefined()
    expect(shareKeyOf('#other')).toBeUndefined()
  })

  it('is the page’s address: a gadget alone at its page in both apps once its link id is known, and a workspace’s own page, with nothing else of where it is shared from', () => {
    const page = sharedPage('https://os.example/app/ws1-3?chat=2#share=k3y', 'ws1', gadget(3), URL_ID)
    expect(page).toBe(`https://os.example/gadget/ws1-${URL_ID}`)
    expect(sharedPage('https://os.example/library/ws1-3', 'ws1', gadget(3), URL_ID)).toBe(`https://os.example/gadget/ws1-${URL_ID}`)
    expect(sharedPage('https://os.example/app/ws1-3', 'ws1', gadget(3), undefined)).toBeUndefined()
    expect(sharedPage('https://os.example/workspace/ws1?tab=members#share=k3y', 'ws1', WHOLE, undefined)).toBe('https://os.example/workspace/ws1')
  })

  it('finds the workspace a shared page is in', () => {
    expect(workspaceOfPath('/workspace/ws1')).toBe('ws1')
    expect(workspaceOfPath('/workspace/ws1/chat/2')).toBe('ws1')
    expect(workspaceOfPath('/app/ws1-3')).toBe('ws1')
    expect(workspaceOfPath(`/gadget/ws1-${URL_ID}`)).toBe('ws1')
    expect(workspaceOfPath(`/app/ws1-${URL_ID}`)).toBeUndefined()
    expect(workspaceOfPath('/gadget/ws1')).toBeUndefined()
    expect(workspaceOfPath('/library/ws1-file-abc')).toBe('ws1')
    expect(workspaceOfPath('/library')).toBeUndefined()
    expect(workspaceOfPath('/')).toBeUndefined()
  })

  it('finds the gadget a link page opens alone, and only on a link page', () => {
    expect(gadgetLinkOfPath(`/gadget/ws1-${URL_ID}`)).toEqual({ workspaceId: 'ws1', urlId: URL_ID })
    expect(gadgetLinkOfPath('/gadget/ws1')).toBeUndefined()
    expect(gadgetLinkOfPath('/gadget/ws1-3')).toBeUndefined()
    expect(gadgetLinkOfPath(`/app/ws1-${URL_ID}`)).toBeUndefined()
    expect(gadgetLinkOfPath(`/library/ws1-${URL_ID}`)).toBeUndefined()
  })

  it('names the target of a link policy, and finds whose one is', () => {
    expect(linkTargetOf(WHOLE)).toBe('workspace')
    expect(linkTargetOf(gadget(3))).toEqual({ gadgetId: 3 })
    expect(appliesTo('workspace', WHOLE)).toBe(true)
    expect(appliesTo({ gadgetId: 3 }, gadget(3))).toBe(true)
    expect(appliesTo({ gadgetId: 4 }, gadget(3))).toBe(false)
    expect(appliesTo('workspace', gadget(3))).toBe(false)
    expect(appliesTo({ gadgetId: 3 }, WHOLE)).toBe(false)
  })
})

const need = (gatekeeperId: number, vendorId: string): ObserverBindingNeed => ({ gatekeeperId, vendorId, resourceTitle: `Connection ${gatekeeperId}` })
const vendor = (id: string, displayName: string, autoProvisionsAccount = false) =>
  ({ id, description: { displayName, autoProvisionsAccount } }) as unknown as GatekeeperVendorInfo

describe('protectedResources', () => {
  const vendors = [vendor('google', 'Google'), vendor('scheduler', 'Scheduled Tasks', true)]
  const doc = { ...need(6, 'google'), resourceTitle: 'Plan', resourceUrl: 'https://docs.google.com/d/1' }

  it('lists each resource once, by its title, with its service and every connection that reads it', () => {
    const resources = protectedResources([need(2, 'scheduler'), need(5, 'Google'), need(5, 'google'), doc, { ...doc, gatekeeperId: 7 }, { ...doc, gatekeeperId: 8, resourceTitle: 'Plan, renamed' }], vendors)
    expect(resources?.map(({ title, url, needs }) => [title, url, needs.map(({ gatekeeperId }) => gatekeeperId)])).toEqual([
      ['Connection 5', undefined, [5]],
      ['Plan', 'https://docs.google.com/d/1', [6, 7, 8]],
    ])
    expect(resources?.[0]?.service).toEqual({ name: 'Google', logoUrl: undefined, color: undefined })
  })

  it('lists the admin connection, which asks no account, as opening only for deployment admins', () => {
    const admin = { ...need(9, ADMIN_CONNECTION_ID), resourceTitle: 'Deployment admin' }
    expect(protectedResources([doc, admin], vendors)?.map(({ title, detail, needs }) => [title, detail, needs.length])).toEqual([
      ['Plan', undefined, 1],
      ['Deployment admin', 'Only deployment admins can open what you share', 1],
    ])
  })

  it('tells resources without an address apart by their titles, and waits for the services', () => {
    expect(protectedResources([need(1, 'google'), need(2, 'google'), { ...need(3, 'google'), resourceTitle: 'Connection 1' }], vendors)?.map(({ needs }) => needs.length)).toEqual([2, 1])
    expect(protectedResources([need(5, 'google')], undefined)).toBeUndefined()
  })

  it('lists names as a sentence does', () => {
    expect(listed(['Google'])).toBe('Google')
    expect(listed(['Google', 'Slack', 'GitHub'])).toBe('Google, Slack and GitHub')
  })
})

// Something read at Google, and how it is reached from the gadget shared, where the server says.
const read = (gatekeeperId: number, resourceTitle: string, paths?: ObserverBindingPathStep[][]): ObserverBindingNeed =>
  ({ gatekeeperId, vendorId: 'google', resourceTitle, ...(paths ? { paths } : {}) })
// A tree as its titles alone, a reason with what is under it.
const shape = (entries: ResourceTreeEntry[]): unknown[] =>
  entries.map((entry) => (entry.kind === 'resource' ? entry.resource.title : [entry.title, entry.detail, shape(entry.entries)]))

describe('resourceTree', () => {
  const vendors = [vendor('google', 'Google'), vendor('slack', 'Slack')]
  const AGENT: ObserverBindingPathStep = { type: 'agentSpawner', id: 20, title: 'Weekly digest' }
  const NOTES: ObserverBindingPathStep = { type: 'gadget', id: 21, title: 'Notes' }
  const HOOK: ObserverBindingPathStep = { type: 'hook', id: 3, title: 'New mail' }
  const PAST: ObserverBindingPathStep = { type: 'historicalRequirement' }
  const tree = (needs: ObserverBindingNeed[]) => resourceTree(protectedResources(needs, vendors)!)

  it('is the resources as they were listed where none says how it is reached, as a workspace’s', () => {
    expect(shape(tree([read(1, 'Plan'), read(2, 'Budget'), read(3, 'Notes', [])]))).toEqual(['Plan', 'Budget', 'Notes'])
  })

  it('has what the gadget reads itself first, then what each gadget, agent and automation on the way puts in scope', () => {
    expect(shape(tree([
      read(1, 'Inbox', [[HOOK]]),
      read(2, 'Old budget', [[PAST]]),
      read(3, 'Hiring plan', [[AGENT]]),
      read(4, 'Team directory', [[AGENT, NOTES]]),
      read(5, 'Plan', [[]]),
    ]))).toEqual([
      'Plan',
      ['Weekly digest', 'Agent that this gadget can start', [
        'Hiring plan',
        ['Notes', 'Gadget that Weekly digest uses', ['Team directory']],
      ]],
      ['New mail', 'Automation that runs this gadget', ['Inbox']],
      ['Read in the past', 'What this gadget read from these may still be stored in it', ['Old budget']],
    ])
  })

  it('has a resource reached more than one way under each, whichever of its connections is', () => {
    const doc = { ...read(1, 'Plan', [[]]), resourceUrl: 'https://docs.google.com/d/1' }
    const entries = tree([doc, { ...doc, gatekeeperId: 2, paths: [[AGENT], [AGENT, PAST]] }])
    expect(shape(entries)).toEqual([
      'Plan',
      ['Weekly digest', 'Agent that this gadget can start', [
        'Plan',
        ['Read in the past', 'What Weekly digest read from these may still be stored in it', ['Plan']],
      ]],
    ])
  })

  it('tells two steps of one name apart, and names the gadget shared as it is given', () => {
    const twin: ObserverBindingPathStep = { type: 'agentSpawner', id: 22, title: 'Weekly digest' }
    const entries = resourceTree(protectedResources([read(1, 'Plan', [[AGENT]]), read(2, 'Budget', [[twin]])], vendors)!, 'Launch checklist')
    expect(entries.map((entry) => (entry.kind === 'reason' ? [entry.key, entry.detail] : entry.kind))).toEqual([
      ['agentSpawner:20', 'Agent that Launch checklist can start'],
      ['agentSpawner:22', 'Agent that Launch checklist can start'],
    ])
  })
})
