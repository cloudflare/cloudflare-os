import { useCallback, useRef, useState, type ReactNode } from 'react'
import type {
  AccessRequest,
  AccessRequestInfo,
  AffectedCollaborator,
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareLinkInfo,
  ShareTarget,
  UserDirectoryRecord,
  WorkpiecesSubscriber,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { Building06Icon, UserGroupIcon } from '@/components/icons'
import { AccessMenu, Banner, Button, ListGroup, MemberListItem, ShareNote } from '@gadgets/ui'
import { AccessRequestList, type AccessRequestRow } from '@/blocks/AccessRequestList'
import { AccessRequestNotice } from '@/blocks/AccessRequestNotice'
import { ConfirmAccessForm, type ConfirmAccessIssue, type ConfirmAccessRow } from '@/blocks/ConfirmAccessForm'
import { InviteField } from '@/blocks/InviteField'
import { ProtectedResourceList, type ProtectedResourceEntry } from '@/blocks/ProtectedResourceList'
import { RemovalDialog, type RemovalDialogProps } from '@/blocks/RemovalDialog'
import { RemoveResourceDialog, type AffectedChat } from '@/blocks/RemoveResourceDialog'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import type { SharingOverseer } from '@/workspaces/SharingSession'
import { ShareWorkspaceDialog } from '@/workspaces/ShareWorkspaceDialog'
import { useReport } from './previewState'
import { Section } from './Section'

const person = (id: string, name: string): AiChatAuthorInfo => ({ type: 'user', id, name })
const ADA = person('ada', 'Ada Lovelace')
const GRACE = person('grace', 'Grace Hopper')
const ALAN = person('alan', 'Alan Turing')
const DIRECTORY: UserDirectoryRecord[] = [GRACE, ALAN, person('margaret', 'Margaret Hamilton'), person('katherine', 'Katherine Johnson'), person('hedy', 'Hedy Lamarr')]
const by = (sharer: string) => ({ type: 'user' as const, sharer, created: new Date(0) })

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

// What someone has once `grant` is added to what they had: editing covers everything.
const granted = (had: CollaboratorAccess | undefined, grant: CollaboratorGrant): CollaboratorAccess => {
  if (grant === 'workspace' || had?.role === 'build') return BUILD
  return { role: 'use', gadgetIds: [...new Set([...(had?.gadgetIds ?? []), grant.gadgetId])] }
}

/**
 * A workspace to share, in memory: Ada owns it, Grace can edit it, and Alan, whom Grace let in, can
 * use its launch checklist.
 */
const fakeSession = ({ viewer = ADA, metadata, failing }: Setup): ApiSession => {
  let people: CollaboratorInfo[] = [
    { profile: GRACE, addedBy: [by('ada')], access: BUILD },
    { profile: ALAN, addedBy: [by('grace')], access: { role: 'use', gadgetIds: [CHECKLIST.id] } },
  ]
  let requirements = [...REQUIREMENTS]
  let own: ShareLinkInfo | undefined
  const meta: WorkspaceMetadata = {
    id: 'notes',
    title: 'Engineering Notes',
    ...(viewer.id === ADA.id ? {} : { owner: ADA, role: 'build' }),
    ...metadata,
  }
  const affected = (id: string): AffectedCollaborator[] =>
    people
      .filter(({ profile, addedBy }) => profile.id === id || (addedBy.length > 0 && addedBy.every((edge) => edge.type === 'user' && edge.sharer === id)))
      .map(({ profile, addedBy, access }) => ({ profile, addedBy, oldAccess: access, newAccess: null }))
  // The chat in the way of removing Gmail, until it is deleted from there.
  let triage = true
  const linkFor = (grant: CollaboratorGrant): ShareLinkInfo =>
    ({ linkId: 'link', created: new Date(), createdBy: viewer, default: true, ...(grant === 'workspace' ? {} : { role: 'use' as const, gadgetId: grant.gadgetId, mode: grant.mode }) })
  // Who asked: Katherine for the checklist, and Alan, who uses it, for the whole workspace.
  let requests: Omit<AccessRequestInfo, 'access'>[] = [
    { id: 'alan-1', profile: ALAN, target: 'workspace', message: 'I’d like to help with the rest of the launch, not just the checklist.', requested: new Date(Date.now() - 3 * 60 * 60 * 1000) },
    { id: 'katherine-1', profile: person('katherine', 'Katherine Johnson'), target: { gadgetId: CHECKLIST.id }, requested: new Date(Date.now() - 20 * 60 * 1000) },
  ]
  // Whether `each` is for `target`: the workspace, or the one gadget.
  const isFor = (each: Omit<AccessRequestInfo, 'access'>, target: ShareTarget) =>
    each.target === 'workspace' ? target === 'workspace' : target !== 'workspace' && each.target.gadgetId === target.gadgetId
  // Ends the request `requestId` of `id` for `target`, if it is still pending.
  const answer = (id: string, requestId: string, target: ShareTarget) => {
    const found = requests.find((each) => each.id === requestId && each.profile.id === id && isFor(each, target))
    requests = requests.filter((each) => each !== found)
    return found
  }
  const sharing = {
    getMetadata: () => later(() => {
      if (failing) throw new Error('The workspace couldn’t be reached.')
      return meta
    }),
    listCollaborators: () => later(() => structuredClone(people)),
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
      const had = people.find(({ profile }) => profile.id === found.id)?.access
      const added: CollaboratorInfo = { profile: { type: 'user', ...found }, addedBy: [by(viewer.id)], access: granted(had, grant) }
      people = [...people.filter(({ profile }) => profile.id !== found.id), added]
      return added
    }),
    previewRemoveCollaborator: (id: string) => later(() => affected(id)),
    removeCollaborator: (id: string, keep: string[]) => later(() => {
      const gone = affected(id).filter(({ profile }) => profile.id === id || !keep.includes(profile.id))
      people = people.filter(({ profile }) => !gone.some((one) => one.profile.id === profile.id))
      return gone
    }),
    listShareLinks: () => later(() => (own ? [own] : [])),
    createShareLink: (grant: CollaboratorGrant) => later(() => {
      own = linkFor(grant)
      return { key: 'preview-key', linkId: 'link' }
    }),
    newShareLinkKey: () => later(() => ({ key: 'preview-key' })),
    revokeShareLink: () => later(() => {
      own = undefined
      return []
    }),
    previewRevokeShareLink: () => later(() => []),
    changeDefaultShareLink: (_linkId: string, grant: CollaboratorGrant) => later(() => {
      own = linkFor(grant)
      return { key: 'preview-key', linkId: 'link', affected: [] }
    }),
    listAccessRequests: (target: ShareTarget) => later(() => requests
      .filter((each) => isFor(each, target))
      .map((each) => ({ ...structuredClone(each), access: people.find(({ profile }) => profile.id === each.profile.id)?.access }))),
    // Approved, the request is an invitation from the viewer.
    approveAccessRequest: (id: string, requestId: string, grant: CollaboratorGrant) => later(() => {
      const found = answer(id, requestId, grant === 'workspace' ? grant : { gadgetId: grant.gadgetId })
      if (!found) throw new Error('This request is no longer pending.')
      const had = people.find((each) => each.profile.id === id)
      const added: CollaboratorInfo = { profile: found.profile, addedBy: [...(had?.addedBy ?? []), by(viewer.id)], access: granted(had?.access, grant) }
      people = [...people.filter((each) => each.profile.id !== id), added]
      return added
    }),
    denyAccessRequest: (id: string, requestId: string, target: ShareTarget) => later(() => answer(id, requestId, target) !== undefined),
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
  { value: 'on', label: 'Can join', hint: 'Anyone with your link can join' },
  { value: 'off', label: 'No access', hint: 'Only people you add can join' },
] as const

const RowsPreview = () => {
  const [link, setLink] = useState<'on' | 'off'>('on')
  const [people, setPeople] = useState(['Grace Hopper', 'Alan Turing'])
  const [landed, setLanded] = useState<string>()
  const add = () => {
    const name = `Guest ${people.length - 1}`
    setPeople([...people, name])
    setLanded(name)
    setTimeout(() => setLanded(undefined), 1200)
  }
  return (
    <Section title="MemberListItem, AccessMenu (the owner's row says what they are, the viewer's says it is theirs; a row the viewer may change has a quiet menu in place of its role, opening in place, its removal last in red; the link is a row of its own, drawn by a glyph, with a choice of what it lets anyone do, the one chosen ticked; a row added lights up where it lands and lets go slowly; a menu out of use while it changes)">
      <Column>
        <ListGroup label="Who has access">
          <MemberListItem name="Ada Lovelace" role="Owner" you />
          {people.map((name) => (
            <MemberListItem
              key={name}
              name={name}
              role="Member"
              landed={landed === name}
              access={<AccessMenu label="Member" of={name} remove={{ label: 'Remove from workspace', onRemove: () => setPeople(people.filter((one) => one !== name)) }} />}
            />
          ))}
          <MemberListItem name="Katherine Johnson" role="Can use" />
          <MemberListItem icon={UserGroupIcon} name="Everyone in Engineering Notes" detail="2 people" role="Can edit" />
          <MemberListItem
            icon={Building06Icon}
            name="Anyone with your link"
            detail="Signed in to Cloudflare OS"
            role=""
            access={<AccessMenu label={LINK.find(({ value }) => value === link)!.label} of="anyone with your link" choices={{ options: LINK, value: link, onChange: setLink }} />}
          />
        </ListGroup>
        <div className="flex items-center gap-2">
          <Button onClick={add}>Add someone</Button>
          <AccessMenu label="Changing…" of="anyone with your link" disabled choices={{ options: LINK, value: 'on', onChange: () => {} }} />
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
    outcome: { left: 'nothing', dependents: [{ id: 'alan', name: 'Alan Turing', invitedBy: 'Grace Hopper' }, { id: 'hedy', name: 'Hedy Lamarr', invitedBy: 'A link' }] },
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

const KATHERINE_ASKS: AccessRequestRow = { id: 'katherine', name: 'Katherine Johnson', requested: new Date(Date.now() - 20 * 60 * 1000) }
const ALAN_ASKS: AccessRequestRow = { id: 'alan', name: 'Alan Turing', message: 'I’d like to help with the rest of the launch, not just the checklist.', requested: new Date(Date.now() - 3 * 60 * 60 * 1000), holds: 'Can use 1 gadget' }

const AccessRequestsPreview = () => {
  const { report, say } = useReport()
  const [request, setRequest] = useState<AccessRequest | null>(null)
  return (
    <Section title="AccessRequestList, AccessRequestNotice (whoever asked for access, first asked first, with what they hold already and what they wrote: Approve and Deny for whoever may let people in, a gadget's Approve a menu of use or view, and nothing to press for anyone else; in place of what someone can't open, Ask for access with an optional message, then that they asked, with what they wrote and Edit message, a message too long saying so before it can be sent)">
      <figure className="flex w-full max-w-md flex-col gap-2 self-start">
        <figcaption className="text-sm text-kumo-subtle">For the workspace, as a member who may invite</figcaption>
        <AccessRequestList requests={[ALAN_ASKS]} onApprove={(id) => say(`approved ${id}`)} onDeny={(id) => say(`denied ${id}`)} />
      </figure>
      <figure className="flex w-full max-w-md flex-col gap-2 self-start">
        <figcaption className="text-sm text-kumo-subtle">For a gadget, deciding on Katherine</figcaption>
        <AccessRequestList
          requests={[KATHERINE_ASKS, { ...ALAN_ASKS, id: 'alan-2' }]}
          deciding="katherine"
          choices={[{ value: 'use', label: 'Can use', hint: 'Opens it live' }, { value: 'view', label: 'Can view', hint: 'Opens a snapshot' }]}
          onApprove={(id, access) => say(`approved ${id} to ${access}`)}
          onDeny={(id) => say(`denied ${id}`)}
        />
      </figure>
      <figure className="flex w-full max-w-md flex-col gap-2 self-start">
        <figcaption className="text-sm text-kumo-subtle">As a member who may not invite</figcaption>
        <AccessRequestList requests={[ALAN_ASKS, KATHERINE_ASKS]} />
      </figure>
      <figure className="flex w-full max-w-md flex-col gap-2 self-start rounded-3xl bg-kumo-tint">
        <figcaption className="px-4 pt-3 text-sm text-kumo-subtle">Where they can't open it ({request ? 'asked' : 'not asked yet'})</figcaption>
        <AccessRequestNotice
          what="gadget"
          request={request}
          onTint
          onSend={(message) => later(() => {
            setRequest({ ...(message ? { message } : {}), requested: request?.requested ?? new Date() })
            say(message ? `asked, saying “${message}”` : 'asked, saying nothing')
            return true
          })}
          onTryAgain={() => setRequest(null)}
        />
      </figure>
      <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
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
    <Section title="ShareWorkspaceDialog (invite by username, grace or katherine, say, to edit everything in it; a name that changes nothing says why without asking; what its connections ask of whoever joins; remove from a person's menu, which asks first and lists who they let in; your own link, on or off, and Copy link follows it; from a gadget, people added use that gadget alone, under one line for everyone who can edit, and its protected resources say what puts each in scope; restricted data and owner-only cautions; someone who can only use it is told they can't share; one that can't be read says so with Try again)">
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
    <AccessRequestsPreview />
  </>
)
