import { useCallback, useRef, useState, type ReactNode } from 'react'
import type {
  AffectedCollaborator,
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  PermissionEdge,
  CollaboratorInfo,
  LinkAccess,
  LinkPolicyInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareTarget,
  UserDirectoryRecord,
  WorkpiecesSubscriber,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { Building06Icon, UserGroupIcon } from '@/components/icons'
import { AccessMenu, Banner, Button, ListGroup, MemberListItem, ShareNote } from '@gadgets/ui'
import { ConfirmAccessForm, type ConfirmAccessIssue, type ConfirmAccessRow } from '@/blocks/ConfirmAccessForm'
import { InviteField } from '@/blocks/InviteField'
import { RemovalDialog, type RemovalDialogProps } from '@/blocks/RemovalDialog'
import { ProtectedResourceList, type ProtectedResourceEntry } from '@/blocks/ProtectedResourceList'
import { RemoveResourceDialog, type AffectedChat } from '@/blocks/RemoveResourceDialog'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import type { SharingOverseer } from '@/workspaces/SharingSession'
import { ShareWorkspaceDialog } from '@/workspaces/ShareWorkspaceDialog'
import { grantOfEdge } from '@/workspaces/sharingRules'
import { useReport } from './previewState'
import { Section } from './Section'

const person = (id: string, name: string): AiChatAuthorInfo => ({ type: 'user', id, name })
const ADA = person('ada', 'Ada Lovelace')
const GRACE = person('grace', 'Grace Hopper')
const ALAN = person('alan', 'Alan Turing')
const MARGARET = person('margaret', 'Margaret Hamilton')
const HEDY = person('hedy', 'Hedy Lamarr')
const DIRECTORY: UserDirectoryRecord[] = [GRACE, ALAN, MARGARET, person('katherine', 'Katherine Johnson'), HEDY]
const fieldsOf = (grant: CollaboratorGrant) =>
  grant === 'workspace' ? { role: 'build' as const } : { role: 'use' as const, gadgetId: grant.gadgetId, ...(grant.mode ? { mode: grant.mode } : {}) }
const invited = (grant: CollaboratorGrant, sharer: string): PermissionEdge => ({ type: 'user', sharer, created: new Date(0), ...fieldsOf(grant) })
const byLink = (grant: CollaboratorGrant): PermissionEdge => ({ type: 'link', created: new Date(0), ...fieldsOf(grant) })
// Which target a grant or a link policy is of: the workspace, or a gadget by its id.
const targetKey = (of: ShareTarget) => (of === 'workspace' ? of : of.gadgetId)

type Setup = {
  label: string
  viewer?: AiChatAuthorInfo
  metadata?: Partial<WorkspaceMetadata>
  /** The workspace cannot be read. */
  failing?: boolean
  /** Shared from one of its gadgets. */
  gadget?: { id: number; title: string }
}

const later = <T,>(value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => {
  try {
    resolve(value())
  } catch (error) {
    reject(error)
  }
}, 500))

const BUILD: CollaboratorAccess = { role: 'build' }
const CHECKLIST = { id: 7, title: 'Launch checklist' }

// What the workspace reads that whoever it is shared with is asked about.
const REQUIREMENTS: ObserverBindingNeed[] = [
  { gatekeeperId: 2, vendorId: 'google', resourceTypeId: 'gmail', resourceTitle: 'Gmail — ada@example.com', resourceUrl: 'https://mail.google.com/' },
  { gatekeeperId: 3, vendorId: 'google', resourceTypeId: 'drive-folder', resourceTitle: 'Q3 budget', resourceUrl: 'https://drive.google.com/drive/folders/q3-budget' },
  { gatekeeperId: 4, vendorId: 'gitlab', resourceTitle: 'All repositories', resourceUrl: 'https://gitlab.com' },
  { gatekeeperId: 6, vendorId: 'google', resourceTypeId: 'document', resourceTitle: 'Hiring plan', resourceUrl: 'https://docs.google.com/document/d/hiring-plan/edit' },
  { gatekeeperId: 5, vendorId: ADMIN_CONNECTION_ID, resourceTitle: 'Deployment admin' },
]
const DIGEST: ObserverBindingPathStep = { type: 'agentSpawner', id: 20, title: 'Weekly digest' }
const NOTES: ObserverBindingPathStep = { type: 'gadget', id: 21, title: 'Meeting notes' }
// How the launch checklist reaches each: the budget itself, and again through its agent; the
// repositories through a gadget the agent uses; the hiring plan only as what it once read.
const REACHED: Record<number, ObserverBindingPathStep[][]> = {
  3: [[], [DIGEST]],
  4: [[DIGEST, NOTES], [{ type: 'hook', id: 2, title: 'New merge request' }]],
  6: [[{ type: 'historicalRequirement' }]],
}

// What someone's edges give them: editing covers everything, and a gadget no edge opens live is only viewed.
const accessOf = (edges: readonly PermissionEdge[]): CollaboratorAccess => {
  const grants = edges.map(grantOfEdge)
  if (grants.includes('workspace')) return BUILD
  const gadgets = grants.flatMap((grant) => (grant === 'workspace' ? [] : [grant]))
  const gadgetIds = [...new Set(gadgets.map(({ gadgetId }) => gadgetId))]
  const viewOnly = gadgetIds.filter((id) => gadgets.every((each) => each.gadgetId !== id || each.mode === 'view'))
  return { role: 'use', gadgetIds, ...(viewOnly.length > 0 ? { viewOnly } : {}) }
}

type PersonRecord = { profile: AiChatAuthorInfo; addedBy: PermissionEdge[] }

/**
 * Who has access, as the server works it out: from the owner and the links, through the edges of
 * whoever can edit, or, once only the owner may let anyone in (`ownerOnly`), through the owner's
 * own edges alone. A `link` edge stays whatever becomes of its target's policy, and gives what
 * that gives now: nothing while it is off, a view if either says so. Those cut off are left out,
 * their records kept.
 */
const reachable = (records: readonly PersonRecord[], policies: readonly LinkPolicyInfo[], ownerOnly: boolean): CollaboratorInfo[] => {
  const counted = (edge: PermissionEdge, builders: ReadonlySet<string>): PermissionEdge[] => {
    if (edge.type === 'user') return builders.has(edge.sharer) ? [edge] : []
    if (edge.type !== 'link') return [edge]
    const policy = ownerOnly ? undefined : policies.find(({ target }) => targetKey(target) === targetKey(grantOfEdge(edge)))
    return policy ? [policy.access === 'view' ? { ...edge, mode: 'view' as const } : edge] : []
  }
  let builders = new Set([ADA.id])
  for (;;) {
    const listed = records.flatMap(({ profile, addedBy }) => {
      const valid = addedBy.flatMap((edge) => counted(edge, builders))
      return valid.length > 0 ? [{ profile, addedBy, access: accessOf(valid) }] : []
    })
    const next = new Set([ADA.id, ...listed.filter(({ access }) => access.role === 'build').map(({ profile }) => profile.id)])
    if (ownerOnly || next.size === builders.size) return listed
    builders = next
  }
}

// Whose access a change narrowed, from who had what before it.
const affectedBy = (before: readonly CollaboratorInfo[], after: readonly CollaboratorInfo[]): AffectedCollaborator[] =>
  before.flatMap(({ profile, addedBy, access }) => {
    const now = after.find((each) => each.profile.id === profile.id)
    return now && JSON.stringify(now.access) === JSON.stringify(access) ? [] : [{ profile, addedBy, oldAccess: access, newAccess: now?.access ?? null }]
  })

/**
 * A workspace to share, in memory: Ada owns it, Grace can edit it, Alan, whom Grace invited, can
 * use its launch checklist while others than Ada may invite, and, while links work there, Margaret
 * joined through the workspace's link and Hedy views the checklist through its own.
 */
const fakeSession = ({ viewer = ADA, metadata, failing }: Setup): ApiSession => {
  let requirements = [...REQUIREMENTS]
  const meta: WorkspaceMetadata = {
    id: 'notes',
    title: 'Engineering Notes',
    ...(viewer.id === ADA.id ? {} : { owner: ADA, role: 'build' }),
    ...metadata,
  }
  const links = meta.ownerInvitesOnly !== true
  const isOwner = viewer.id === ADA.id
  let records: PersonRecord[] = [
    { profile: GRACE, addedBy: [invited('workspace', ADA.id)] },
    { profile: ALAN, addedBy: [invited({ gadgetId: CHECKLIST.id }, GRACE.id)] },
    ...(links ? [{ profile: MARGARET, addedBy: [byLink('workspace')] }, { profile: HEDY, addedBy: [byLink({ gadgetId: CHECKLIST.id, mode: 'view' })] }] : []),
  ]
  let policies: LinkPolicyInfo[] = links
    ? [
        { target: 'workspace', access: 'join' },
        { target: { gadgetId: CHECKLIST.id }, access: 'view' },
      ]
    : []
  const edit = (id: string, change: (edges: PermissionEdge[]) => PermissionEdge[]) => {
    records = records.map((each) => (each.profile.id === id ? { ...each, addedBy: change(each.addedBy) } : each))
  }
  // The viewer's edge giving `grant`, in place of one of theirs to the same.
  const grantEdge = (id: string, grant: CollaboratorGrant) =>
    edit(id, (edges) => [...edges.filter((edge) => edge.type !== 'user' || edge.sharer !== viewer.id || (grant !== 'workspace' && targetKey(grantOfEdge(edge)) !== grant.gadgetId)), invited(grant, viewer.id)])
  // Keeps what each of `kept` lost, as the viewer's.
  const reRoot = (lost: readonly AffectedCollaborator[], kept: readonly string[] | 'everyone') => {
    for (const { profile, oldAccess } of lost) {
      if (kept !== 'everyone' && !kept.includes(profile.id)) continue
      if (oldAccess.role === 'build') grantEdge(profile.id, 'workspace')
      else for (const gadgetId of oldAccess.gadgetIds) grantEdge(profile.id, oldAccess.viewOnly?.includes(gadgetId) ? { gadgetId, mode: 'view' } : { gadgetId })
    }
  }
  // The edges the viewer's removal cuts: every one for the owner, else their own.
  const severs = (gadgetId: number | undefined) => (edge: PermissionEdge) =>
    (isOwner || (edge.type === 'user' && edge.sharer === viewer.id)) && (gadgetId === undefined || (edge.role === 'use' && edge.gadgetId === gadgetId))
  const severed = (id: string, gadgetId: number | undefined) =>
    records.map((each) => (each.profile.id === id ? { ...each, addedBy: each.addedBy.filter((edge) => !severs(gadgetId)(edge)) } : each))
  // The chat in the way of removing Gmail, until it is deleted from there.
  let triage = true
  const reach = (of: readonly PersonRecord[] = records) => reachable(of, policies, !links)
  const sharing = {
    getMetadata: () => later(() => {
      if (failing) throw new Error('The workspace couldn’t be reached.')
      return meta
    }),
    listCollaborators: () => later(() => structuredClone(reach())),
    // A gadget's say how each is reached, as the server's do for one shared to use.
    listObserverRequirements: (grant: CollaboratorGrant) => later(() => (grant === 'workspace' ? requirements : requirements.map((need) => ({ ...need, paths: REACHED[need.gatekeeperId] ?? [[]] })))),
    preflightShare: () => later(() => ({ connections: [] })),
    getGatekeeperById: (id: number) => ({
      getId: () => later(() => id),
      listChatsUsing: () => later(() => (id === 2 && triage ? [{ id: 101, title: 'Weekly inbox triage', created: new Date(0), updated: new Date(0) }] : [])),
      remove: () => later(() => { requirements = requirements.filter((need) => need.gatekeeperId !== id) }),
      [Symbol.dispose]: () => {},
    }),
    addCollaborator: (username: string, grant: CollaboratorGrant) => later(() => {
      const found = DIRECTORY.find(({ id }) => id === username.trim().toLowerCase())
      if (!found) return null
      if (!records.some(({ profile }) => profile.id === found.id)) records = [...records, { profile: { type: 'user', ...found }, addedBy: [] }]
      grantEdge(found.id, grant)
      return reach().find(({ profile }) => profile.id === found.id)!
    }),
    changeCollaboratorAccess: (id: string, gadgetId: number, mode: 'use' | 'view') => later(() => {
      const before = reach()
      if (mode === 'use') grantEdge(id, { gadgetId })
      else edit(id, (edges) => edges.map((edge) => (severs(gadgetId)(edge) ? { ...edge, mode: 'view' as const } : edge)))
      return affectedBy(before, reach())
    }),
    previewRemoveCollaborator: (id: string, gadgetId?: number) => later(() => affectedBy(reach(), reach(severed(id, gadgetId)))),
    removeCollaborator: (id: string, keepUsers: string[], gadgetId?: number) => later(() => {
      const before = reach()
      records = severed(id, gadgetId)
      reRoot(affectedBy(before, reach()).filter(({ profile }) => profile.id !== id), keepUsers)
      return affectedBy(before, reach())
    }),
    listLinkPolicies: () => later(() => structuredClone(policies)),
    // Turned off, the policy's link edges go; otherwise they stay, and give what it gives now. Whoever is kept keeps what they lost.
    setLinkPolicy: (target: ShareTarget, access: LinkAccess | null, keepUsers: string[] | 'everyone') => later(() => {
      if (access !== null && !links) throw new Error('Only the owner can let people in to this workspace, so links are off.')
      const before = reach()
      policies = [...policies.filter((each) => targetKey(each.target) !== targetKey(target)), ...(access ? [{ target, access }] : [])]
      if (!access) records = records.map((each) => ({ ...each, addedBy: each.addedBy.filter((edge) => edge.type !== 'link' || targetKey(grantOfEdge(edge)) !== targetKey(target)) }))
      reRoot(affectedBy(before, reach()), keepUsers)
      return affectedBy(before, reach())
    }),
    // Nobody here came in by a share link made before link policies.
    listShareLinks: () => later(() => []),
    // Lists the checklist, whose link id its link names it by.
    subscribeToWorkpieces: (subscriber: WorkpiecesSubscriber) => later(() => {
      void subscriber.entry({ ...CHECKLIST, urlId: '7c0ffee07C0FFEE07c0ffe', type: 'gadget' })
      void subscriber.ready()
      return { [Symbol.dispose]: () => {} }
    }),
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  } satisfies SharingOverseer
  const overseer = {
    ...sharing,
    // What deleting that chat takes with it (`readChatDeletion`): a change nobody kept.
    getChatMetadata: (id: number) => later(() => (id === 101 && triage
      ? { id, title: 'Weekly inbox triage', started: new Date(0), lastActive: new Date(0), mode: 'review', proposedChangeWorkpieces: [7] }
      : null)),
    subscribeToWorkpieces: (subscriber: { entry(summary: object): void; ready(): void }) => later(() => {
      subscriber.entry({ id: 7, type: 'gadget', title: 'Inbox digest' })
      subscriber.ready()
      return { [Symbol.dispose]: () => {}, onRpcBroken: () => {} }
    }),
    listAgentSpawners: () => later(() => []),
    deleteChat: () => later(() => { triage = false }),
  }
  const api = {
    openWorkspace: () => overseer,
    listGatekeeperVendors: () => later(() => [
      {
        id: 'google',
        description: { displayName: 'Google', color: '#1a73e8' },
        supportedResources: [
          { id: 'gmail', urlPattern: 'https://mail.google.com/*', title: 'Gmail Mailbox', description: '', ownerOnly: true },
          { id: 'drive-folder', urlPattern: 'https://drive.google.com/drive/folders/:folderId', title: 'Google Drive Folder', description: '' },
          { id: 'document', urlPattern: 'https://docs.google.com/document/d/:docId/*', title: 'Google Doc', description: '' },
        ],
      },
      { id: 'gitlab', description: { displayName: 'GitLab', color: '#fc6d26' }, supportedResources: [] },
    ]),
    searchUsers: (query: string, exclude: string[]) => later(() =>
      DIRECTORY.filter(({ id, name }) => !exclude.includes(id) && name.toLowerCase().includes(query.toLowerCase()))),
  }
  // A fake of the few calls sharing makes, answered with plain objects, which is all it awaits.
  return { api: api as unknown as ApiSession['api'], user: viewer, userChanged: () => {}, reconnecting: false }
}

const SETUPS: Record<string, Setup> = {
  owner: { label: 'As the owner' },
  member: { label: 'As someone who can edit (Grace)', viewer: GRACE },
  gadget: { label: 'From a gadget', gadget: CHECKLIST },
  restricted: { label: 'Restricted data', metadata: { containsRestrictedData: true } },
  ownerOnly: { label: 'Owner invites only', metadata: { ownerInvitesOnly: true, containsRestrictedData: true } },
  ownerOnlyMember: { label: 'Owner invites only, as Grace', viewer: GRACE, metadata: { ownerInvitesOnly: true } },
  user: { label: 'As someone who can only use it', viewer: ALAN, metadata: { owner: ADA, role: 'use' } },
  failing: { label: 'Can’t be read', failing: true },
}

/** The dialog over its own fake workspace, opened by a button, and made afresh each time. */
const DialogDemo = ({ setup }: { setup: keyof typeof SETUPS }) => {
  const [open, setOpen] = useState(false)
  const [round, setRound] = useState(0)
  const [session, setSession] = useState<ApiSession>()
  const { label, gadget } = SETUPS[setup]
  const start = () => {
    setSession(fakeSession(SETUPS[setup]))
    setRound((current) => current + 1)
    setOpen(true)
  }
  return (
    <>
      <Button onClick={start}>{label}</Button>
      {session && (
        <ApiContext value={session}>
          <ShareWorkspaceDialog
            workspaceId={`notes-${round}`}
            title="Engineering Notes"
            gadget={gadget}
            open={open}
            onOpenChange={setOpen}
          />
        </ApiContext>
      )}
    </>
  )
}

const Column = ({ children }: { children: ReactNode }) => <div className="flex w-full max-w-lg flex-col gap-3">{children}</div>

const LINK = [
  { value: 'off', label: 'Restricted', hint: 'Only people you add can join' },
  { value: 'join', label: 'Can join', hint: 'Anyone with the link can join' },
] as const

const RowsPreview = () => {
  const [link, setLink] = useState<'join' | 'off'>('join')
  const [people, setPeople] = useState(['Grace Hopper', 'Alan Turing'])
  const [landed, setLanded] = useState<string>()
  const add = () => {
    const name = `Guest ${people.length - 1}`
    setPeople([...people, name])
    setLanded(name)
    setTimeout(() => setLanded(undefined), 1200)
  }
  return (
    <Section title="MemberListItem, AccessMenu (the owner's row says what they are, the viewer's says it is theirs; under each name, who invited them or that the link let them in; a row the viewer may change has a quiet menu in place of its role, opening in place, its removal last in red; the link is General access, a row drawn by a glyph, with a choice of what it lets anyone do, the one chosen ticked; a row added lights up where it lands and lets go slowly; a menu out of use while it changes)">
      <Column>
        <ListGroup label="Who has access">
          <MemberListItem name="Ada Lovelace" role="Owner" you />
          {people.map((name, index) => (
            <MemberListItem
              key={name}
              name={name}
              role="Member"
              detail={index % 2 === 0 ? 'Invited by you' : 'Joined through link'}
              landed={landed === name}
              access={<AccessMenu label="Member" of={name} remove={{ label: 'Remove from workspace', onRemove: () => setPeople(people.filter((one) => one !== name)) }} />}
            />
          ))}
          <MemberListItem name="Katherine Johnson" role="Can use" detail="Invited by Grace Hopper, Joined through link" />
          <MemberListItem icon={UserGroupIcon} name="Everyone in Engineering Notes" detail="2 people" role="Can edit" />
        </ListGroup>
        <ListGroup label="General access">
          <MemberListItem
            icon={Building06Icon}
            name="Anyone with the link"
            detail={link === 'off' ? 'Only people with access can open it' : 'Signed in to Cloudflare OS'}
            role=""
            access={<AccessMenu label={LINK.find(({ value }) => value === link)!.label} of="anyone with the link" choices={{ options: LINK, value: link, onChange: setLink }} />}
          />
        </ListGroup>
        <div className="flex items-center gap-2">
          <Button onClick={add}>Add someone</Button>
          <AccessMenu label="Changing…" of="anyone with the link" disabled choices={{ options: LINK, value: 'join', onChange: () => {} }} />
        </div>
      </Column>
    </Section>
  )
}

const InvitePreview = () => {
  const { report, say } = useReport()
  const [value, setValue] = useState('')
  const searched = value.trim() === '' ? [] : DIRECTORY.filter(({ name }) => name.toLowerCase().includes(value.toLowerCase()))
  return (
    <Section title="InviteField, ShareNote (type a name to see matches, Grace or Katherine, say, moved through with the arrow keys; Escape puts the list away and a second closes what it is in; while it sends, it holds what was sent; a search that fails says so; without a search it asks for a username; what came of it, or what to know first, is a note under it, and what went wrong a banner)">
      <Column>
        <InviteField value={value} onValueChange={setValue} onInvite={(id) => say(`invited ${id}`)} pending={false} suggestions={{ people: searched, searching: false, failed: false }} />
        <p role="status" className="text-sm text-kumo-subtle">{report}</p>
        <InviteField value="katherine" onValueChange={() => {}} onInvite={() => {}} pending />
        <InviteField value="nobody" onValueChange={() => {}} onInvite={() => {}} pending={false} invalid describedBy="preview-invalid" />
        <div id="preview-invalid"><Banner title="There’s no account with that username or email." /></div>
        <ShareNote tone="success">Grace Hopper can now work on everything in Engineering Notes.</ShareNote>
        <ShareNote tone="info">Grace Hopper can already edit this workspace.</ShareNote>
        <ShareNote tone="success">Katherine Johnson can now use Launch checklist.</ShareNote>
        <ShareNote tone="caution" detail="Anyone you invite can read it, and ask its agent about it.">This workspace has read restricted data</ShareNote>
      </Column>
    </Section>
  )
}

const REMOVALS: Record<string, { label: string } & Partial<RemovalDialogProps>> = {
  checking: { label: 'Checking' },
  dependents: {
    label: 'With people they let in',
    outcome: { left: 'nothing', dependents: [{ id: 'alan', name: 'Alan Turing', how: 'Invited by Grace Hopper' }, { id: 'katherine', name: 'Katherine Johnson', how: 'Invited by Grace Hopper, Joined with a share link' }] },
  },
  use: { label: 'Can still use some of it', outcome: { left: 'use', dependents: [] } },
  gadget: { label: 'From a gadget', outcome: { left: 'nothing', dependents: [] }, gadget: 'Launch checklist' },
  keeps: { label: 'Keeps access another way', outcome: { left: 'unchanged', dependents: [] } },
  unknown: { label: 'Couldn’t check', unknown: 'The workspace couldn’t be reached.' },
  failing: { label: 'Removing fails', outcome: { left: 'nothing', dependents: [] }, onConfirm: () => later(() => { throw new Error('Grace Hopper couldn’t be removed: try again.') }) },
}

const RemovalPreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<string>()
  const [open, setOpen] = useState(false)
  const [removing, setRemoving] = useState<Set<string>>(new Set())
  const props = shown ? REMOVALS[shown] : undefined
  return (
    <Section title="RemovalDialog (asks what taking access would do before it can be confirmed: that they lose it, can still use it through someone else, or keep it another way; those let in only through them are listed to be taken off too, each kept unless ticked, the button counting them; a failure stays in it, under why)">
      {Object.entries(REMOVALS).map(([key, { label }]) => (
        <Button
          key={key}
          onClick={() => {
            setShown(key)
            setRemoving(new Set())
            setOpen(true)
          }}
        >
          {label}
        </Button>
      ))}
      <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
      {props && (
        <RemovalDialog
          open={open}
          onOpenChange={setOpen}
          name="Grace Hopper"
          removing={removing}
          onRemovingChange={setRemoving}
          onConfirm={() => later(() => {
            say(`removed Grace Hopper and ${removing.size} more`)
            setOpen(false)
          })}
          {...props}
        />
      )}
    </Section>
  )
}

const RESOURCE_REMOVALS: Record<string, { label: string; chats?: AffectedChat[]; unknown?: boolean; failing?: boolean }> = {
  none: { label: 'No chat read from it', chats: [] },
  one: { label: 'One chat read from it', chats: [{ id: 1, title: 'Adding Cloudflare-OS GitHub Repository' }] },
  several: {
    label: 'Several chats read from it',
    chats: [
      { id: 1, title: 'Adding Cloudflare-OS GitHub Repository' },
      { id: 2, title: 'Triage open issues for the release' },
      { id: 3, title: '' },
    ],
  },
  unknown: { label: 'Couldn’t check', unknown: true },
  failing: { label: 'Removing fails', chats: [], failing: true },
}

const ResourceRemovalPreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<string>()
  const props = shown ? RESOURCE_REMOVALS[shown] : undefined
  // The chats deleted from the dialog, which the check again leaves out.
  const deleted = useRef(new Set<number>())
  // Stable while one is shown: the dialog checks the chats again whenever this changes.
  const loadChats = useCallback(() => later(() => {
    if (props?.unknown) throw new Error('The workspace couldn’t be reached.')
    return (props?.chats ?? []).filter(({ id }) => !deleted.current.has(id))
  }), [props])
  const loadChatLosses = useCallback((chat: AffectedChat) => later(() => (
    chat.id === 1
      ? { newGadgets: [], unkept: ['Release notes'], workingCopies: ['cloudflare-os'], pendingActions: 0, agentWorking: false }
      : { newGadgets: [], unkept: [], workingCopies: [], pendingActions: 0, agentWorking: false }
  )), [])
  return (
    <Section title="RemoveResourceDialog (removes a protected resource only once no chat has read from it; where some have, lists them to be deleted first, each asked about in its place, and turns to the removal once none is left, as chats are never deleted along with it)">
      {Object.entries(RESOURCE_REMOVALS).map(([key, { label }]) => (
        <Button key={key} onClick={() => { deleted.current.clear(); setShown(key) }}>{label}</Button>
      ))}
      <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
      {props && (
        <RemoveResourceDialog
          open
          onOpenChange={(open) => { if (!open) setShown(undefined) }}
          title="cloudflare/cloudflare-os"
          loadChats={loadChats}
          loadChatLosses={loadChatLosses}
          onDeleteChat={(chat) => later(() => {
            deleted.current.add(chat.id)
            say(`deleted chat ${chat.id}`)
          })}
          onConfirm={() => later(() => {
            if (props.failing) throw new Error('The connection is busy: try again.')
            say('removed cloudflare/cloudflare-os')
            setShown(undefined)
          })}
        />
      )}
    </Section>
  )
}

const GOOGLE = { id: 'google', name: 'Google', color: '#e8f0fe' }
const GITLAB = { id: 'gitlab', name: 'GitLab', color: '#fc6d26' }
const SLACK = { id: 'slack', name: 'Slack', color: '#4a154b' }
const idle = { pending: false, onSelect: () => {} }

// One of the viewer's accounts, with what keeps it from doing wherever it is chosen.
type DemoAccount = { id: number; name: string; expired?: boolean; issue?: ConfirmAccessIssue }
// What is asked about, with the account it starts on and the one it was refused for.
type DemoResource = { key: string; title: string; service: typeof GOOGLE; accounts: DemoAccount[]; refused?: { account: number; reason: string } }

const PERSONAL: DemoAccount = { id: 1, name: 'ada@example.com' }
const WORK: DemoAccount = { id: 2, name: 'ada@work.example.com', expired: true, issue: { kind: 'signed-out', signIn: idle } }
const CHANNELS: DemoAccount = { id: 3, name: 'Ada · Analytical Engines', issue: { kind: 'needs-access', missing: ['Channel'], grant: idle } }

// What is asked about, first time and again; the same doc read by three connections is one line.
const ACCESS: Record<'first' | 'again' | 'one', { label: string; resources: DemoResource[] }> = {
  first: {
    label: 'Confirming access: an account chosen once for each service (choose the work account for Google, or for one of its documents)',
    resources: [
      { key: 'doc', title: 'Q3 budget', service: GOOGLE, accounts: [PERSONAL, WORK] },
      { key: 'sheet', title: 'Forecast', service: GOOGLE, accounts: [PERSONAL, WORK] },
      { key: 'deck', title: 'Q3 kickoff deck, with a name long enough that it has to wrap onto a second line', service: GOOGLE, accounts: [PERSONAL, WORK] },
      { key: 'planning', title: '#planning', service: SLACK, accounts: [CHANNELS] },
      { key: 'leads', title: '#platform-leads', service: SLACK, accounts: [CHANNELS] },
      { key: 'repos', title: 'All repositories', service: GITLAB, accounts: [] },
    ],
  },
  again: {
    label: 'Asked again, with why: two that the account chosen can’t open, each switched by itself or all at once from Google’s line',
    resources: [
      { key: 'doc', title: 'Q3 budget', service: GOOGLE, accounts: [PERSONAL, { ...WORK, expired: false, issue: undefined }], refused: { account: 1, reason: 'This account can’t open the file.' } },
      { key: 'sheet', title: 'Hiring plan', service: GOOGLE, accounts: [PERSONAL, { ...WORK, expired: false, issue: undefined }], refused: { account: 1, reason: 'This account can’t open the file.' } },
      { key: 'deck', title: 'Q3 kickoff deck', service: GOOGLE, accounts: [PERSONAL, { ...WORK, expired: false, issue: undefined }] },
    ],
  },
  one: {
    label: 'One resource, and the one account they have there',
    resources: [{ key: 'doc', title: 'Q3 budget', service: GOOGLE, accounts: [PERSONAL] }],
  },
}

// The lines as the form is given them: each with the account chosen for it, the first to start with, and what is wrong with that one.
const accessRows = (resources: DemoResource[], chosen: Record<string, number>): ConfirmAccessRow[] => resources.map(({ key, title, service, accounts, refused }) => {
  const account = accounts.find(({ id }) => id === (chosen[key] ?? accounts[0]?.id))
  const issue = account?.issue ?? (account && refused?.account === account.id ? { kind: 'refused' as const, reason: refused.reason } : undefined)
  return {
    key,
    title,
    service,
    accounts: accounts.map(({ id, name, expired = false }) => ({ id, name, expired })),
    chosen: account?.id,
    ready: account !== undefined && !issue,
    issue,
    connect: idle,
  }
})

const ConfirmAccessDemo = ({ which }: { which: keyof typeof ACCESS }) => {
  const [chosen, setChosen] = useState<Record<string, number>>({})
  const { label, resources } = ACCESS[which]
  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="max-w-[36rem] text-sm text-kumo-subtle">{label}</figcaption>
      {/* As a gadget's pane has it, on its tint, at about a pane's height. */}
      <div className="flex h-[36rem] w-[36rem] max-w-full flex-col rounded-2xl bg-kumo-tint ring-1 ring-kumo-line">
        <ConfirmAccessForm
          what="Q3 planning"
          again={which === 'again'}
          rows={accessRows(resources, chosen)}
          onChoose={(key, id) => setChosen((current) => ({ ...current, [key]: id }))}
          onChooseForService={(serviceId, id) => setChosen((current) => ({ ...current, ...Object.fromEntries(resources.filter(({ service }) => service.id === serviceId).map(({ key }) => [key, id])) }))}
          onConfirm={() => setChosen({})}
        />
      </div>
    </figure>
  )
}

const resource = (key: string, title: string, service: { name: string; color?: string }, more: { url?: string; detail?: string } = {}): ProtectedResourceEntry =>
  ({ kind: 'resource', resource: { key, title, service, ...more } })
const BUDGET = resource('budget', 'Q3 budget', GOOGLE)
const REPOS = resource('repos', 'All repositories', GITLAB, { url: 'https://gitlab.com' })
const ADMIN = resource('admin', 'Deployment admin', { name: 'Deployment admin' }, { detail: 'Only deployment admins can open what you share' })

// What a workspace's are listed as, and a gadget's, under what puts each in scope.
const RESOURCE_LISTS: { label: string; entries: ProtectedResourceEntry[] }[] = [
  { label: 'A workspace’s', entries: [BUDGET, REPOS, ADMIN] },
  {
    label: 'A gadget’s, with why',
    entries: [
      BUDGET,
      {
        kind: 'reason',
        key: 'agent',
        title: 'Weekly digest',
        detail: 'Agent that this gadget can start',
        entries: [
          BUDGET,
          { kind: 'reason', key: 'notes', title: 'Meeting notes, with a name long enough that it has to wrap onto a second line', detail: 'Gadget that Weekly digest uses', entries: [REPOS] },
        ],
      },
      { kind: 'reason', key: 'hook', title: 'New merge request', detail: 'Automation that runs this gadget', entries: [REPOS] },
      { kind: 'reason', key: 'past', title: 'Read in the past', detail: 'What this gadget read from these may still be stored in it', entries: [resource('hiring', 'Hiring plan', GOOGLE)] },
    ],
  },
]

const PRIVATE_GMAIL = resource('gmail', 'Gmail — ada@example.com', GOOGLE, { url: 'https://mail.google.com/' })

/** Sharing a workspace: the dialog over fake workspaces, and each of the blocks it is made of. */
export const SharingPreview = () => (
  <>
    <Section title="ShareWorkspaceDialog (invite by username, grace or katherine, say, to edit everything in it; a name that changes nothing says why without asking; what its connections ask of whoever joins; each person with who invited them or that they joined through the link, removed from their menu by whoever may (the owner anyone, Grace only Alan, whom she invited), asked first, removing Grace taking Alan too unless kept; General access, what the link gives anyone who opens it, and Copy link, the page's address; from a gadget, people added use or view that gadget alone, under one line for everyone who can edit, and can be switched between the two, and its protected resources say what puts each in scope; restricted data and owner-only cautions, links off; someone who can only use it is told they can't share; one that can't be read says so with Try again)">
      {Object.keys(SETUPS).map((setup) => <DialogDemo key={setup} setup={setup} />)}
    </Section>
    <Section title="ProtectedResourceList (what whoever it is shared with must see for themselves, each under its service’s logo, linked where it has an address; Private resources sorted into their own subsection above everything else)">
      <figure className="flex w-full max-w-md flex-col gap-2 self-start">
        <figcaption className="text-sm text-kumo-subtle">With a private connection (Private · Other protected resources)</figcaption>
        <div className="flex flex-col gap-5">
          <ProtectedResourceList
            heading={{ title: 'Private', count: 1, description: 'These resources prevent other people from opening this workspace.' }}
            entries={[PRIVATE_GMAIL]}
          />
          <ProtectedResourceList
            heading={{ title: 'Other protected resources', count: 3 }}
            entries={[BUDGET, REPOS, ADMIN]}
          />
        </div>
      </figure>
      {RESOURCE_LISTS.map(({ label, entries }) => (
        <figure key={label} className="flex w-full max-w-md flex-col gap-2 self-start">
          <figcaption className="text-sm text-kumo-subtle">{label}</figcaption>
          <ProtectedResourceList entries={entries} />
        </figure>
      ))}
    </Section>
    <Section title="ConfirmAccessForm (someone it was shared with confirms their own accounts can see what it reads before it opens, as the page, where it would be: each service once, with the account everything read there is shown with, chosen once for them all, a choice of several, or Connect, and what would make the one chosen do, such as signing in again; under it what it reads, each resource once, however many connections read it, with a chevron where they have another account to show it with; shown with more than one, the service says so and each says which; asked again, why each was refused, and the way to switch it; Confirm only once each will do)">
      {(Object.keys(ACCESS) as (keyof typeof ACCESS)[]).map((which) => <ConfirmAccessDemo key={which} which={which} />)}
    </Section>
    <RowsPreview />
    <InvitePreview />
    <RemovalPreview />
    <ResourceRemovalPreview />
  </>
)
