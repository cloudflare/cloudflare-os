import { describe, expect, it } from 'vitest'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { failedPreflightReport, summarizeSharePreflight } from '@gadgets/workshop-shared/share-preflight-ui'
import type {
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  PermissionEdge,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareLinkInfo,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import {
  alreadyInvited,
  appliesTo,
  canNarrow,
  canRemove,
  grantOf,
  holdsOnlyView,
  howAdmitted,
  type GrantSources,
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
const fields = (grant: CollaboratorGrant) =>
  grant === 'workspace' ? { role: 'build' as const } : { role: 'use' as const, gadgetId: grant.gadgetId, ...(grant.mode ? { mode: grant.mode } : {}) }
const invited = (grant: CollaboratorGrant, sharer: string): PermissionEdge => ({ type: 'user', sharer, created: new Date(0), ...fields(grant) })
const byLink = (grant: CollaboratorGrant): PermissionEdge => ({ type: 'link', created: new Date(0), ...fields(grant) })
const byShareKey = (grant: CollaboratorGrant, keyId = 'k'): PermissionEdge => ({ type: 'shareKey', keyId, created: new Date(0), ...fields(grant) })
const BUILD: CollaboratorAccess = { role: 'build' }
const uses = (...gadgetIds: number[]): CollaboratorAccess => ({ role: 'use', gadgetIds })
const collaborator = (id: string, access: CollaboratorAccess = BUILD, addedBy: PermissionEdge[] = [invited('workspace', 'ada')]): CollaboratorInfo => ({ profile: person(id), addedBy, access })
const WHOLE: ShareTarget = { kind: 'workspace' }
const URL_ID = '0123456789abcdefABCDEF'
const gadget = (gadgetId: number, title = 'Budget'): ShareTarget => ({ kind: 'gadget', gadgetId, title })
const metadata = (change: Partial<WorkspaceMetadata> = {}): WorkspaceMetadata => ({ id: 'ws', title: 'Engineering', ...change })
const ada = person('ada', 'Ada Lovelace')

describe('shareStanding', () => {
  it('takes the viewer to own a workspace whose metadata names no owner', () => {
    expect(shareStanding(metadata(), ada)).toEqual({ owner: ada, isOwner: true, canShare: true, ownerOnly: false })
  })

  it('lets someone who can edit share until only the owner may', () => {
    const owned = { owner: person('grace'), role: 'build' as const }
    expect(shareStanding(metadata(owned), ada).canShare).toBe(true)
    expect(shareStanding(metadata({ ...owned, ownerInvitesOnly: true }), ada).canShare).toBe(false)
    expect(shareStanding(metadata({ ownerInvitesOnly: true }), ada).canShare).toBe(true)
  })

  it('never lets someone who can only use it share', () => {
    expect(shareStanding(metadata({ owner: person('grace'), role: 'use' }), ada).canShare).toBe(false)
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
})

describe('howAdmitted', () => {
  const names = new Map([['ada', 'Ada Lovelace'], ['grace', 'Grace Hopper']])
  const shareLink = (linkId: string, maker: string): ShareLinkInfo => ({ linkId, created: new Date(0), createdBy: person(maker), grant: 'workspace' })
  // Ada owns it, and Grace and Edsger edit it; Grace's share link still works.
  const open: GrantSources = { owner: ada, ownerOnly: false, collaborators: [collaborator('grace'), collaborator('edsger')], shareLinks: [shareLink('k', 'grace')] }

  it('names who invited them to what is shared, the viewer as you', () => {
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'grace')]), WHOLE, open, names, 'ada')).toBe('Invited by Grace Hopper')
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'ADA')]), WHOLE, open, names, 'ada')).toBe('Invited by you')
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'edsger')]), WHOLE, open, names, 'ada')).toBe('Invited by edsger')
  })

  it('says the link, or a share link, let them in, invitations first', () => {
    expect(howAdmitted(collaborator('alan', uses(3), [byLink({ gadgetId: 3 })]), gadget(3), open, names, 'ada')).toBe('Joined through link')
    expect(howAdmitted(collaborator('alan', BUILD, [byShareKey('workspace')]), WHOLE, open, names, 'ada')).toBe('Joined with a share link')
    expect(howAdmitted(collaborator('alan', uses(3), [byLink({ gadgetId: 3 }), invited({ gadgetId: 3, mode: 'view' }, 'grace')]), gadget(3), open, names, 'ada'))
      .toBe('Invited by Grace Hopper, Joined through link')
  })

  it('names only the owner’s invitations once only the owner may invite', () => {
    const ownerOnly = { ...open, ownerOnly: true }
    const alan = collaborator('alan', uses(3), [byLink({ gadgetId: 3 }), byShareKey({ gadgetId: 3 }), invited({ gadgetId: 3 }, 'grace'), invited({ gadgetId: 3 }, 'ada')])
    expect(howAdmitted(alan, gadget(3), ownerOnly, names, 'ada')).toBe('Invited by you')
    expect(howAdmitted(alan, gadget(3), ownerOnly, names, 'grace')).toBe('Invited by Ada Lovelace')
  })

  it('says nothing of a share link since revoked, or not yet read', () => {
    const alan = collaborator('alan', BUILD, [invited('workspace', 'ada'), byShareKey('workspace', 'revoked')])
    expect(howAdmitted(alan, WHOLE, open, names, 'grace')).toBe('Invited by Ada Lovelace')
    expect(howAdmitted(collaborator('alan', BUILD, [byShareKey('workspace')]), WHOLE, { ...open, shareLinks: undefined }, names, 'ada')).toBeUndefined()
  })

  it('says nothing of an invitation, or a share link, from whoever no longer edits it', () => {
    const graceUses = { ...open, collaborators: [collaborator('grace', uses(3)), collaborator('edsger')] }
    const alan = collaborator('alan', BUILD, [invited('workspace', 'grace'), byShareKey('workspace'), invited('workspace', 'edsger')])
    expect(howAdmitted(alan, WHOLE, open, names, 'ada')).toBe('Invited by Grace Hopper, Invited by edsger, Joined with a share link')
    expect(howAdmitted(alan, WHOLE, graceUses, names, 'ada')).toBe('Invited by edsger')
    expect(howAdmitted(collaborator('alan', BUILD, [invited('workspace', 'margaret')]), WHOLE, open, names, 'ada')).toBeUndefined()
  })

  it('says nothing of their edges to anything else', () => {
    const alan = collaborator('alan', uses(3, 4), [invited({ gadgetId: 4 }, 'grace'), byLink('workspace')])
    expect(howAdmitted(alan, gadget(3), open, names, 'ada')).toBeUndefined()
    expect(howAdmitted(alan, gadget(4), open, names, 'ada')).toBe('Invited by Grace Hopper')
  })
})

describe('canRemove and canNarrow', () => {
  const owner = { isOwner: true, canShare: true }
  const editor = { isOwner: false, canShare: true }
  const alan = collaborator('alan', uses(3, 4), [invited({ gadgetId: 3 }, 'grace'), invited({ gadgetId: 4, mode: 'view' }, 'ada'), byLink({ gadgetId: 3 })])

  it('lets the owner remove or narrow anyone, and anyone else only through edges of their own', () => {
    expect(canRemove(alan, gadget(3), owner, 'edsger')).toBe(true)
    expect(canRemove(alan, gadget(3), editor, 'grace')).toBe(true)
    expect(canRemove(alan, gadget(3), editor, 'edsger')).toBe(false)
    expect(canNarrow(alan, 3, owner, 'edsger')).toBe(true)
    expect(canNarrow(alan, 3, editor, 'grace')).toBe(true)
    expect(canNarrow(alan, 3, editor, 'ada')).toBe(false)
    expect(canNarrow(alan, 4, editor, 'ada')).toBe(false)
  })

  it('lets anyone remove from a gadget only what they gave of that gadget, and from the workspace anything they gave', () => {
    expect(canRemove(alan, gadget(4), editor, 'grace')).toBe(false)
    expect(canRemove(alan, gadget(4), editor, 'ada')).toBe(true)
    expect(canRemove(alan, WHOLE, editor, 'grace')).toBe(true)
  })

  it('lets an editor remove what they gave once only the owner may share, though not narrow it', () => {
    const ownerOnlyEditor = { isOwner: false, canShare: false }
    expect(canRemove(alan, gadget(3), ownerOnlyEditor, 'grace')).toBe(true)
    expect(canNarrow(alan, 3, ownerOnlyEditor, 'grace')).toBe(false)
  })
})

describe('inviteRefusal', () => {
  const people = [collaborator('grace'), collaborator('alan', uses(3), [invited({ gadgetId: 3 }, 'ada')])]

  it('says why an invite would change nothing', () => {
    expect(inviteRefusal('ADA', WHOLE, ada, 'ada', people)).toBe('Ada Lovelace owns this workspace.')
    expect(inviteRefusal('grace', gadget(3), ada, 'ada', people)).toBe('grace is already a member of this workspace.')
    expect(inviteRefusal('alan', gadget(3), ada, 'ada', people)).toBe('alan can already use Budget.')
  })

  it('lets someone who uses a gadget be let edit, or use another, and anyone new in', () => {
    expect(inviteRefusal('alan', WHOLE, ada, 'ada', people)).toBeUndefined()
    expect(inviteRefusal('alan', gadget(4), ada, 'ada', people)).toBeUndefined()
    expect(inviteRefusal('barbara', gadget(3), ada, 'ada', people)).toBeUndefined()
  })

  it('lets someone who only views a gadget be let use it, and whoever uses it not be given less', () => {
    const viewers = [collaborator('alan', uses(3), [invited({ gadgetId: 3 }, 'ada')]), collaborator('edsger', { role: 'use', gadgetIds: [3], viewOnly: [3] }, [invited({ gadgetId: 3, mode: 'view' }, 'ada')])]
    expect(inviteRefusal('edsger', gadget(3), ada, 'ada', viewers)).toBeUndefined()
    expect(inviteRefusal('edsger', gadget(3), ada, 'ada', viewers, 'view')).toBe('edsger can already view Budget.')
    expect(inviteRefusal('alan', gadget(3), ada, 'ada', viewers, 'view')).toBe('alan can already use Budget.')
  })

  it('counts only the viewer’s own edges, so anyone may add theirs beside another’s or a link’s', () => {
    const others = [collaborator('grace', BUILD, [invited('workspace', 'edsger'), byLink('workspace')])]
    expect(inviteRefusal('grace', WHOLE, ada, 'ada', others)).toBeUndefined()
    expect(alreadyInvited(others[0]!, WHOLE, 'use', 'ada')).toBe(false)
    expect(inviteRefusal('grace', WHOLE, ada, 'EDSGER', others)).toBe('grace is already a member of this workspace.')
    expect(alreadyInvited(others[0]!, gadget(3), 'use', 'edsger')).toBe(true)
  })
})

describe('links', () => {
  it('reads the key an old shared link carries in its fragment', () => {
    expect(shareKeyOf('#share=k3y')).toBe('k3y')
    expect(shareKeyOf('#share=')).toBeUndefined()
    expect(shareKeyOf('#other')).toBeUndefined()
  })

  it('is the address, on the app’s origin, that names what is shared by its url id alone, and unknown until that is', () => {
    expect(sharedPage('https://os.example', gadget(3), URL_ID)).toBe(`https://os.example/gadget/${URL_ID}`)
    expect(sharedPage('https://os.example', gadget(3), undefined)).toBeUndefined()
    expect(sharedPage('https://os.example', WHOLE, URL_ID)).toBe(`https://os.example/workspace/${URL_ID}`)
    // Never by the workspace's id, which its link's policy lets no one in by.
    expect(sharedPage('https://os.example', WHOLE, undefined)).toBeUndefined()
  })

  it('finds the workspace a page is in, as its path names it', () => {
    expect(workspaceOfPath('/workspace/ws1')).toBe('ws1')
    expect(workspaceOfPath('/workspace/ws1/chat/2')).toBe('ws1')
    expect(workspaceOfPath(`/workspace/${URL_ID}/chat/2`)).toBe(URL_ID)
    expect(workspaceOfPath('/app/ws1-3')).toBe('ws1')
    expect(workspaceOfPath('/app/ws1-3/settings')).toBe('ws1')
    expect(workspaceOfPath('/library/ws1-file-abc')).toBe('ws1')
    expect(workspaceOfPath('/library/templates/t1')).toBeUndefined()
    expect(workspaceOfPath('/library')).toBeUndefined()
    expect(workspaceOfPath('/settings')).toBeUndefined()
    expect(workspaceOfPath('/')).toBeUndefined()
    // A link page says nothing of its gadget's workspace; malformed escapes name none.
    expect(workspaceOfPath(`/gadget/${URL_ID}`)).toBeUndefined()
    expect(workspaceOfPath('/gadget/ws1')).toBeUndefined()
    expect(workspaceOfPath('/workspace/%')).toBeUndefined()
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
  ({ id, supportedResources: [], description: { displayName, autoProvisionsAccount } }) as unknown as GatekeeperVendorInfo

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

  it('keeps the owner-only hint and product icon when grouping bindings, falling back to vendor branding', () => {
    const google = {
      ...vendors[0],
      description: { ...vendors[0].description, logo: { url: '/google.svg' }, color: '#4285f4' },
      supportedResources: [
        { id: 'gmail', urlPattern: 'https://mail.google.com/*', title: 'Mailbox', description: '', ownerOnly: true, icon: { url: '/gmail.svg' } },
        { id: 'docs', urlPattern: 'https://docs.google.com/*', title: 'Doc', description: '' },
      ],
    }
    const inbox = { ...need(1, 'Google'), resourceTitle: 'Inbox' }
    const resources = protectedResources([inbox, { ...inbox, gatekeeperId: 2, resourceTypeId: 'gmail' }, doc], [google])
    expect(resources?.filter(resource => resource.ownerOnly).map(resource => resource.title)).toEqual(['Inbox'])
    expect(resources?.[0]?.service).toEqual({ name: 'Google', logoUrl: '/gmail.svg' })
    expect(resources?.[1]?.service).toEqual({ name: 'Google', logoUrl: '/google.svg', color: '#4285f4' })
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

describe('summarizeSharePreflight', () => {
  const entries = [
    { item: { key: '1', title: 'Q4 Forecast' }, isPrivate: false, gatekeeperIds: [1] },
    { item: { key: '2', title: 'Gmail' }, isPrivate: true, gatekeeperIds: [2] },
    { item: { key: '3', title: '#eng' }, isPrivate: false, gatekeeperIds: [3] },
  ]

  it('orders private, then denied (with shareUrl), then unknown, and sets canRecheck', () => {
    const summary = summarizeSharePreflight(entries, {
      connections: [
        { gatekeeperId: 1, recipients: [{ recipient: 'bob@example.com', result: { status: 'denied', resources: [{ url: 'https://docs.google.com/spreadsheets/d/1' }] } }] },
        { gatekeeperId: 2, recipients: [{ recipient: 'bob@example.com', result: { status: 'denied' } }] },
        { gatekeeperId: 3, recipients: [{ recipient: 'bob@example.com', result: { status: 'unknown' } }] },
      ],
    })

    expect(summary.warnings).toEqual([
      { key: '2', title: 'Gmail', status: 'private' },
      {
        key: '1', title: 'Q4 Forecast', status: 'denied', shareUrl: 'https://docs.google.com/spreadsheets/d/1',
        recipients: { denied: ['bob@example.com'], unknown: [] },
      },
      { key: '3', title: '#eng', status: 'unknown', recipients: { denied: [], unknown: ['bob@example.com'] } },
    ])
    expect(summary.allAllowed).toBe(false)
    expect(summary.canRecheck).toBe(true)
    expect(summary.checkedCount).toBe(3)
    // Private and denied stop a share; unknown only adds a note.
    expect(summary.blockingCount).toBe(2)
  })

  it('names who each resource locks out and who it could not verify, a denial outranking an unknown', () => {
    const summary = summarizeSharePreflight([entries[0]!], {
      connections: [{
        gatekeeperId: 1,
        recipients: [
          { recipient: 'bob@example.com', result: { status: 'denied' } },
          { recipient: 'carol@example.com', result: { status: 'unknown' } },
          { recipient: 'dan@example.com', result: { status: 'allowed' } },
        ],
      }],
    })

    expect(summary.warnings).toEqual([{
      key: '1', title: 'Q4 Forecast', status: 'denied',
      recipients: { denied: ['bob@example.com'], unknown: ['carol@example.com'] },
    }])
    expect(summary.blockingCount).toBe(1)
  })

  it('counts nothing as blocking when every warning is only unverified', () => {
    const summary = summarizeSharePreflight([entries[2]!], {
      connections: [{ gatekeeperId: 3, recipients: [{ recipient: 'bob@example.com', result: { status: 'unknown' } }] }],
    })

    expect(summary.warnings.map(({ status }) => status)).toEqual(['unknown'])
    expect(summary.blockingCount).toBe(0)
  })

  it('marks allAllowed when every non-ambient connection returns allowed, ignoring ambient unknown', () => {
    const shareable = [
      ...entries.filter((e) => !e.isPrivate),
      { item: { key: '4', title: 'Scheduled Tasks' }, isPrivate: false, ambient: true, gatekeeperIds: [4] },
    ]
    const summary = summarizeSharePreflight(shareable, {
      connections: [
        { gatekeeperId: 1, recipients: [{ recipient: 'bob@example.com', result: { status: 'allowed' } }] },
        { gatekeeperId: 3, recipients: [{ recipient: 'bob@example.com', result: { status: 'allowed' } }] },
        { gatekeeperId: 4, recipients: [{ recipient: 'bob@example.com', result: { status: 'unknown' } }] },
      ],
    })

    expect(summary.warnings).toEqual([])
    expect(summary.allAllowed).toBe(true)
    expect(summary.canRecheck).toBe(false)
    expect(summary.checkedCount).toBe(2)
  })

  it('drops non-http(s) shareUrl values and turns failedPreflightReport into unknown warnings', () => {
    const unsafe = summarizeSharePreflight([entries[0]!], {
      connections: [{
        gatekeeperId: 1,
        recipients: [{ recipient: 'bob@example.com', result: { status: 'denied', resources: [{ url: 'javascript:alert(1)' }] } }],
      }],
    })
    expect(unsafe.warnings[0]?.shareUrl).toBeUndefined()

    const failed = summarizeSharePreflight(entries, failedPreflightReport(entries, ['Bob@Example.com']))
    expect(failed.warnings.map(({ key, status }) => [key, status])).toEqual([
      ['2', 'private'],
      ['1', 'unknown'],
      ['3', 'unknown'],
    ])
    expect(failed.warnings[1]?.recipients).toEqual({ denied: [], unknown: ['bob@example.com'] })
    expect(failed.blockingCount).toBe(1)
  })
})
