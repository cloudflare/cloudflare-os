import { useState, type ReactNode } from 'react'
import type {
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorGrantInfo,
  CollaboratorInfo,
  LinkAccess,
  LinkPolicyInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareTarget,
  UserDirectoryRecord,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { Building06Icon, UserGroupIcon } from '@/components/icons'
import { AccessMenu, Banner, Button, ListGroup, MemberListItem, ShareNote } from '@gadgets/ui'
import { ConfirmAccessForm, type ConfirmAccessIssue, type ConfirmAccessRow } from '@/blocks/ConfirmAccessForm'
import { InviteField } from '@/blocks/InviteField'
import { ProtectedResourceList, type ProtectedResourceEntry } from '@/blocks/ProtectedResourceList'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import type { SharingOverseer } from '@/workspaces/SharingSession'
import { ShareWorkspaceDialog } from '@/workspaces/ShareWorkspaceDialog'
import { useReport } from './previewState'
import { Section } from './Section'

const person = (id: string, name: string): AiChatAuthorInfo => ({ type: 'user', id, name })
const ADA = person('ada', 'Ada Lovelace')
const GRACE = person('grace', 'Grace Hopper')
const ALAN = person('alan', 'Alan Turing')
const MARGARET = person('margaret', 'Margaret Hamilton')
const HEDY = person('hedy', 'Hedy Lamarr')
const DIRECTORY: UserDirectoryRecord[] = [GRACE, ALAN, MARGARET, person('katherine', 'Katherine Johnson'), HEDY]
const invited = (grant: CollaboratorGrant, invitedBy: string): CollaboratorGrantInfo => ({ grant, via: 'invite', invitedBy, created: new Date(0) })
const byLink = (grant: CollaboratorGrant): CollaboratorGrantInfo => ({ grant, via: 'link', created: new Date(0) })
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
const CHECKLIST = { id: 7, urlId: '7c0ffee07c0ffee07c0ffee07c0ffee0', title: 'Launch checklist' }

// What the workspace reads that whoever it is shared with is asked about.
const REQUIREMENTS: ObserverBindingNeed[] = [
  { gatekeeperId: 3, vendorId: 'google', resourceTitle: 'Q3 budget' },
  { gatekeeperId: 4, vendorId: 'gitlab', resourceTitle: 'All repositories', resourceUrl: 'https://gitlab.com' },
  { gatekeeperId: 6, vendorId: 'google', resourceTitle: 'Hiring plan' },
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

// What someone's grants give them: editing covers everything, and a gadget no grant opens live is only viewed.
const accessOf = (grants: readonly CollaboratorGrantInfo[]): CollaboratorAccess => {
  if (grants.some(({ grant }) => grant === 'workspace')) return BUILD
  const gadgets = grants.flatMap(({ grant }) => (grant === 'workspace' ? [] : [grant]))
  const gadgetIds = [...new Set(gadgets.map(({ gadgetId }) => gadgetId))]
  const viewOnly = gadgetIds.filter((id) => gadgets.every((each) => each.gadgetId !== id || each.mode === 'view'))
  return { role: 'use', gadgetIds, ...(viewOnly.length > 0 ? { viewOnly } : {}) }
}

const collaborator = (profile: AiChatAuthorInfo, grants: CollaboratorGrantInfo[]): CollaboratorInfo => ({ profile, grants, access: accessOf(grants) })

/**
 * A workspace to share, in memory: Ada owns it, Grace can edit it, Alan, whom Grace invited, can
 * use its launch checklist, and, while links work there, Margaret joined by the workspace's link
 * and Hedy views the checklist by its own.
 */
const fakeSession = ({ viewer = ADA, metadata, failing }: Setup): ApiSession => {
  const meta: WorkspaceMetadata = {
    id: 'notes',
    title: 'Engineering Notes',
    ...(viewer.id === ADA.id ? {} : { owner: ADA, role: 'build' }),
    ...metadata,
  }
  const links = meta.ownerInvitesOnly !== true
  let people: CollaboratorInfo[] = [
    collaborator(GRACE, [invited('workspace', ADA.id)]),
    collaborator(ALAN, [invited({ gadgetId: CHECKLIST.id }, GRACE.id)]),
    ...(links ? [collaborator(MARGARET, [byLink('workspace')]), collaborator(HEDY, [byLink({ gadgetId: CHECKLIST.id, mode: 'view' })])] : []),
  ]
  let policies: LinkPolicyInfo[] = links
    ? [
        { target: 'workspace', access: 'join', updated: new Date(0) },
        { target: { gadgetId: CHECKLIST.id }, access: 'view', updated: new Date(0) },
      ]
    : []
  // Changes what `id` holds, and lets them go once they hold nothing.
  const regrant = (id: string, change: (grants: CollaboratorGrantInfo[]) => CollaboratorGrantInfo[]) => {
    people = people.flatMap((each) => {
      if (each.profile.id !== id) return [each]
      const left = change(each.grants)
      return left.length > 0 ? [collaborator(each.profile, left)] : []
    })
  }
  const overseer = {
    getMetadata: () => later(() => {
      if (failing) throw new Error('The workspace couldn’t be reached.')
      return meta
    }),
    listCollaborators: () => later(() => structuredClone(people)),
    // A gadget's say how each is reached, as the server's do for one shared to use.
    listObserverRequirements: (grant: CollaboratorGrant) => later(() => (grant === 'workspace' ? REQUIREMENTS : REQUIREMENTS.map((need) => ({ ...need, paths: REACHED[need.gatekeeperId] ?? [[]] })))),
    // The grant replaces their invitation to what it grants.
    addCollaborator: (username: string, grant: CollaboratorGrant) => later(() => {
      const found = DIRECTORY.find(({ id }) => id === username.trim().toLowerCase())
      if (!found) return null
      if (!people.some(({ profile }) => profile.id === found.id)) people = [...people, collaborator({ type: 'user', ...found }, [])]
      regrant(found.id, (grants) => [...grants.filter((each) => each.via !== 'invite' || targetKey(each.grant) !== targetKey(grant)), invited(grant, viewer.id)])
      return people.find(({ profile }) => profile.id === found.id)!
    }),
    changeCollaboratorAccess: (id: string, gadgetId: number, mode: 'use' | 'view') => later(() => {
      regrant(id, (grants) => [...grants.filter(({ grant }) => targetKey(grant) !== gadgetId), invited(mode === 'view' ? { gadgetId, mode } : { gadgetId }, viewer.id)])
      return []
    }),
    removeCollaborator: (id: string, gadgetId?: number) => later(() => {
      regrant(id, (grants) => (gadgetId === undefined ? [] : grants.filter(({ grant }) => targetKey(grant) !== gadgetId)))
      return []
    }),
    listLinkPolicies: () => later(() => structuredClone(policies)),
    // Turned off or narrowed, whoever it let in keeps what it gave them as the viewer's
    // invitation, as the dialog asks (`"everyone"`).
    setLinkPolicy: (target: ShareTarget, access: LinkAccess | null) => later(() => {
      if (access !== null && !links) throw new Error('Only the owner can let people in to this workspace, so links are off.')
      policies = [...policies.filter((each) => targetKey(each.target) !== targetKey(target)), ...(access ? [{ target, access, updated: new Date() }] : [])]
      if (access === null || access === 'view') {
        for (const { profile } of people) {
          regrant(profile.id, (grants) => grants.map((each) => (each.via === 'link' && targetKey(each.grant) === targetKey(target) ? invited(each.grant, viewer.id) : each)))
        }
      }
      return []
    }),
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  } satisfies SharingOverseer
  const api = {
    openWorkspace: () => overseer,
    listGatekeeperVendors: () => later(() => [{ id: 'google', description: { displayName: 'Google Drive', color: '#1a73e8' }, supportedResources: [] }, { id: 'gitlab', description: { displayName: 'GitLab', color: '#fc6d26' }, supportedResources: [] }]),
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
            page={gadget ? 'https://example.com/app/notes-7' : 'https://example.com/workspace/notes'}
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
              detail={index % 2 === 0 ? 'Invited by you' : 'By the link'}
              landed={landed === name}
              access={<AccessMenu label="Member" of={name} remove={{ label: 'Remove from workspace', onRemove: () => setPeople(people.filter((one) => one !== name)) }} />}
            />
          ))}
          <MemberListItem name="Katherine Johnson" role="Can use" detail="Invited by Grace Hopper, and by the link" />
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

/** Sharing a workspace: the dialog over fake workspaces, and each of the blocks it is made of. */
export const SharingPreview = () => (
  <>
    <Section title="ShareWorkspaceDialog (invite by username, grace or katherine, say, to edit everything in it; a name that changes nothing says why without asking; what its connections ask of whoever joins; each person with who invited them or that the link let them in, removed from their menu at once, as that takes nobody else's; General access, what the link gives anyone who opens it, and Copy link, the page's address; from a gadget, people added use or view that gadget alone, under one line for everyone who can edit, and can be switched between the two, and its protected resources say what puts each in scope; restricted data and owner-only cautions, links off; someone who can only use it is told they can't share; one that can't be read says so with Try again)">
      {Object.keys(SETUPS).map((setup) => <DialogDemo key={setup} setup={setup} />)}
    </Section>
    <Section title="ProtectedResourceList (what whoever it is shared with must see for themselves, each under its service’s logo, linked where it has an address; a gadget’s under what puts each in scope: what it reads itself first, then its agents, the gadgets they use, its automations, and what it only read in the past, one reached more than one way under each)">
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
  </>
)
