import type {
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  LinkAccess,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareTarget as LinkTarget,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { parseGadgetLinkId, parseItemPageId } from '@/aside/asideItems'

/** What a workspace's metadata says of who may share it, as the viewer. */
export type ShareStanding = {
  /** The workspace's owner: the viewer, unless the metadata names someone else. */
  owner: AiChatAuthorInfo
  isOwner: boolean
  /**
   * The viewer can give people access. Only the owner and those who can edit can, and once the
   * workspace has read data that each person must be let in to by the owner, only the owner.
   */
  canShare: boolean
  /**
   * The viewer can change or take away anyone's access but the owner's, and set what its links
   * give: the owner and whoever can edit, even once only the owner may let anyone in.
   */
  canManage: boolean
  /** The owner alone can add people (`ownerInvitesOnly`), and every link is off. */
  ownerOnly: boolean
}

export const shareStanding = (metadata: WorkspaceMetadata, viewer: AiChatAuthorInfo): ShareStanding => {
  const isOwner = metadata.owner === undefined
  const ownerOnly = metadata.ownerInvitesOnly === true
  const canManage = metadata.role !== 'use'
  return {
    owner: metadata.owner ?? viewer,
    isOwner,
    canShare: canManage && (isOwner || !ownerOnly),
    canManage,
    ownerOnly,
  }
}

/**
 * What is being shared: a whole workspace, whose people can edit everything in it, or one of its
 * gadgets, whose people can only use it.
 */
export type ShareTarget = { kind: 'workspace' } | { kind: 'gadget'; gadgetId: number; title: string }

/**
 * What a gadget is shared for: itself, which whoever it is shared with opens live once they have
 * confirmed their own access to what it reads ("use"), or only a static snapshot of it, which asks
 * nothing of them ("view", see `CollaboratorGrant`). A workspace is shared only as itself.
 */
export type GadgetAccess = 'use' | 'view'

/** What each is called, wherever someone's access is said. */
export const ACCESS_LABELS: Record<GadgetAccess, string> = { use: 'Can use', view: 'Can view' }

/** What sharing `target` gives whoever it is shared with, the server's way: a gadget for `access`, to use it unless said. */
export const grantOf = (target: ShareTarget, access: GadgetAccess = 'use'): CollaboratorGrant =>
  target.kind !== 'gadget' ? 'workspace' : access === 'view' ? { gadgetId: target.gadgetId, mode: 'view' } : { gadgetId: target.gadgetId }

/** Whose link it is, the server's way: the workspace's, or one gadget's. */
export const linkTargetOf = (target: ShareTarget): LinkTarget =>
  target.kind === 'gadget' ? { gadgetId: target.gadgetId } : 'workspace'

/** Whether a link policy, or a grant, the server lists is of `target`. */
export const appliesTo = (what: LinkTarget, target: ShareTarget) =>
  target.kind === 'gadget' ? what !== 'workspace' && what.gadgetId === target.gadgetId : what === 'workspace'

/** What a link gives, as a person's access is said: a workspace's lets anyone join it. */
export const LINK_LABELS: Record<LinkAccess, string> = { join: 'Can join', ...ACCESS_LABELS }

/** Whether someone may only view the gadget, as a snapshot. Not whoever edits, who has every gadget in full. */
export const holdsOnlyView = (access: CollaboratorAccess, gadgetId: number) =>
  access.role === 'use' && access.viewOnly?.includes(gadgetId) === true

/**
 * The first message of the chat that Ask agent to fix starts from a gadget's snapshot, for the
 * gadget titled `title`, as main's share dialog words it. Its terms follow the agent's system
 * prompt (`packages/workshop-backend/src/agent.ts`), which explains Gadgets, server.js, client.js,
 * storage and bindings, and says nothing of snapshots.
 */
export const snapshotFixPrompt = (title: string) => `The Gadget ${JSON.stringify(title)} doesn't work well as a snapshot. Adapt it so that it does.

A snapshot is how people the user shares a Gadget with can view it without access to its bindings. It runs the Gadget's current server.js and client.js, but as a separate copy of the Gadget's Durable Object:

* The copy starts with a copy of everything the Gadget has saved in its private storage (the Durable Objects KV and SQLite storage APIs), read through those same APIs.
* The copy has no bindings: its \`this.env\` is empty and it cannot make network requests. RPC stubs the Gadget stored, including persistent stubs, fail to load.
* So the snapshot shows only what the Gadget saved. Anything the Gadget fetches through a binding when the UI asks for it is missing from the snapshot. Save data read through bindings to storage when it is read, so the snapshot can show it.
* The copy may write to its storage, but those writes are discarded when the snapshot is refreshed with a new copy of the Gadget's storage. A snapshot is refreshed every time the viewer opens it, and whenever they choose to refresh it. Never rely on a snapshot keeping anything it writes.
* Viewers can also download the snapshot through the Gadget's export formats. These exports run against the snapshot's copy too: a browser-mode export renders client.js against it, and \`ExportHandler\` in server.js runs in the copy, with an empty \`this.env\`.

client.js can tell it is running as a snapshot, including in a browser-mode export, from \`globalThis.gadgetRenderMode === "snapshot"\`; when it is not a snapshot, \`gadgetRenderMode\` is not defined. In a snapshot, present a read-only version of the UI, so viewers do not make changes that are silently lost on refresh. Make sure that every method client.js calls, and every export format \`getExportFormats()\` lists, still works, or fails with a clear message, when the bindings are missing.`

/** Whether someone's access covers what is being shared: editing covers everything, using only the gadgets it names. */
export const covers = (access: CollaboratorAccess, target: ShareTarget) =>
  access.role === 'build' || (target.kind === 'gadget' && access.gadgetIds.includes(target.gadgetId))

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Why sharing `target` with `userId` would change nothing, if it would not. The server takes a
 * grant someone already has without complaint, and a typed name gets past any search's
 * exclusions, so this is asked first. Someone who uses some of its gadgets may still be let edit.
 */
export const inviteRefusal = (userId: string, target: ShareTarget, owner: AiChatAuthorInfo, collaborators: readonly CollaboratorInfo[], access: GadgetAccess = 'use') => {
  if (sameId(owner.id, userId)) return `${owner.name} owns this workspace.`
  const existing = collaborators.find(({ profile }) => sameId(profile.id, userId))
  if (!existing || !covers(existing.access, target)) return undefined
  if (existing.access.role === 'build') return `${existing.profile.name} is already a member of this workspace.`
  if (target.kind !== 'gadget') return undefined
  // Someone who can only view it can still be let use it.
  if (holdsOnlyView(existing.access, target.gadgetId)) return access === 'view' ? `${existing.profile.name} can already view ${target.title}.` : undefined
  return `${existing.profile.name} can already use ${target.title}.`
}

/**
 * The address a link to `target` is, on the origin of `page`, the one it is shared from, and with
 * nothing else of it: the address is the link, and its policy says who it lets in. A workspace's
 * is its page; a gadget's is the gadget alone (`/gadget/<workspace>-<urlId>`), named by its link
 * id (`GadgetSummary.urlId`), the same page in this app and the old one, so that the link works
 * for whoever is served either; unknown until that id is. Its own page here (`/app/`,
 * `/library/`) is unknown to the old one.
 */
export const sharedPage = (page: string, workspaceId: string, target: ShareTarget, urlId: string | undefined) =>
  target.kind !== 'gadget' ? new URL(`/workspace/${encodeURIComponent(workspaceId)}`, page).href
    : urlId === undefined ? undefined
    : new URL(`/gadget/${encodeURIComponent(workspaceId)}-${urlId}`, page).href

const SHARE = 'share='

/**
 * How someone came to have what is shared, as their row says it under their name: who invited
 * them (the viewer as "you"; `names` by profile id), or the link, which let them in when they
 * opened it, or both. Their grants of anything else are not said. Undefined where neither.
 */
export const howAdmitted = (person: CollaboratorInfo, target: ShareTarget, names: ReadonlyMap<string, string>, viewerId: string) => {
  const held = person.grants.filter(({ grant }) => appliesTo(grant, target))
  const invite = held.find((each) => each.via === 'invite')
  const invited = invite && `Invited by ${sameId(invite.invitedBy, viewerId) ? 'you' : names.get(invite.invitedBy) ?? invite.invitedBy}`
  const byLink = held.some(({ via }) => via === 'link')
  if (invited && byLink) return `${invited}, and by the link`
  return invited ?? (byLink ? 'By the link' : undefined)
}

/** The key a shared link carries in its fragment (`#share=…`), if it carries one. */
export const shareKeyOf = (hash: string) => {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  return fragment.startsWith(SHARE) && fragment.length > SHARE.length ? decodeURIComponent(fragment.slice(SHARE.length)) : undefined
}

/**
 * The workspace a page's path is in: a workspace's own pages, an item's (`/app/`, `/library/`) and
 * a link's (`/gadget/`), which name it first.
 */
export const workspaceOfPath = (pathname: string) => {
  const [first, second] = pathname.split('/').filter(Boolean)
  if (second === undefined) return undefined
  const id = decodeURIComponent(second)
  if (first === 'workspace') return id
  if (first === 'app' || first === 'library') return parseItemPageId(id)?.workspaceId
  if (first === 'gadget') return parseGadgetLinkId(id)?.workspaceId
  return undefined
}

/** The gadget a link page (`/gadget/<workspaceId>-<urlId>`) opens alone, where the path is one. */
export const gadgetLinkOfPath = (pathname: string) => {
  const page = /^\/gadget\/([^/]+)\/?$/.exec(pathname)
  return page ? parseGadgetLinkId(decodeURIComponent(page[1])) : undefined
}

/**
 * One of what a workspace reads that someone given it must be able to see with their own account,
 * with the connections that read it (`needs`): several often read the same one, which is the one
 * thing to see.
 */
export type ProtectedResource = {
  /** Which it is (`resourceIdentity`). */
  key: string
  title: string
  url?: string
  vendorId: string
  service: { name: string; logoUrl?: string; color?: string }
  /** Shown in place of the service's name: what the admin connection asks of whoever is added. */
  detail?: string
  needs: ObserverBindingNeed[]
}

/**
 * Which resource a connection reads, the same for every connection that reads it: its service and
 * its address, or, without one, its title.
 */
export const resourceIdentity = ({ vendorId, resourceUrl, resourceTitle }: Pick<ObserverBindingNeed, 'vendorId' | 'resourceUrl' | 'resourceTitle'>) =>
  `${vendorId.toLowerCase()} ${resourceUrl ? `url:${resourceUrl}` : `title:${resourceTitle}`}`

/**
 * What someone given it must be able to see with their own account before they can open it, by
 * name, in the order its connections were made: those of its connections that need a sign-in, each
 * resource once however many of its connections read it. One whose service sets up an account by
 * itself (Skills, Scheduled Tasks) asks nothing of anyone, so it is left out, as is one not among
 * `vendors`. The admin connection asks no account but admits only deployment admins, so it is
 * listed, saying so. Undefined until the services are known.
 *
 * With `every`, it is every one of them, for confirming access, where each connection has to be
 * answered: those whose service sets up an account by itself, and any of a service not known here,
 * named by its id.
 */
export const protectedResources = (requirements: readonly ObserverBindingNeed[], vendors: readonly GatekeeperVendorInfo[] | undefined, { every = false } = {}): ProtectedResource[] | undefined => {
  if (!vendors) return undefined
  const byId = new Map(vendors.map((vendor) => [vendor.id.toLowerCase(), vendor.description]))
  const resources = new Map<string, ProtectedResource>()
  for (const need of requirements) {
    if (need.vendorId === ADMIN_CONNECTION_ID) {
      const key = resourceIdentity(need)
      resources.set(key, {
        key,
        title: need.resourceTitle,
        vendorId: need.vendorId,
        service: { name: 'Deployment admin' },
        detail: 'Only deployment admins can open what you share',
        needs: [...resources.get(key)?.needs ?? [], need],
      })
      continue
    }
    const known = byId.get(need.vendorId.toLowerCase())
    if (!every && (!known || known.autoProvisionsAccount)) continue
    const vendor = known ?? { displayName: need.vendorId, logo: undefined, color: undefined }
    const key = resourceIdentity(need)
    const listed = resources.get(key)
    if (listed) {
      if (!listed.needs.some(({ gatekeeperId }) => gatekeeperId === need.gatekeeperId)) listed.needs.push(need)
      continue
    }
    resources.set(key, {
      key,
      title: need.resourceTitle || vendor.displayName,
      ...(need.resourceUrl ? { url: need.resourceUrl } : {}),
      vendorId: need.vendorId,
      service: { name: vendor.displayName, logoUrl: vendor.logo?.url, color: vendor.color },
      needs: [need],
    })
  }
  return [...resources.values()]
}

/**
 * What the list of protected resources shows: one of them, or a reason some are asked about, such
 * as an agent the gadget starts, with what it puts in scope under it.
 */
export type ResourceTreeEntry =
  | { kind: 'resource'; resource: ProtectedResource }
  | { kind: 'reason'; key: string; title: string; detail: string; entries: ResourceTreeEntry[] }

type PathStep = ObserverBindingPathStep

// Gadgets and agents before automations, and what was only read in the past last.
const STEP_RANK: Record<PathStep['type'], number> = { gadget: 0, agentSpawner: 0, hook: 1, historicalRequirement: 2 }

const stepKey = (step: PathStep) => (step.type === 'historicalRequirement' ? step.type : `${step.type}:${step.id}`)

// What is in scope at one place on the way: the resources reached there, and the steps on from it.
type Branch = { resources: Map<string, ProtectedResource>; steps: Map<string, { step: PathStep; under: Branch }> }
const branch = (): Branch => ({ resources: new Map(), steps: new Map() })

// What a step on the way to a resource is to what it hangs off, as the list says it.
const stepWords = (step: PathStep, owner: string) => {
  switch (step.type) {
    case 'gadget':
      return { title: step.title, detail: `Gadget that ${owner} uses` }
    case 'agentSpawner':
      return { title: step.title, detail: `Agent that ${owner} can start` }
    case 'hook':
      return { title: step.title, detail: `Automation that runs ${owner}` }
    case 'historicalRequirement':
      return { title: 'Read in the past', detail: `What ${owner} read from these may still be stored in it` }
  }
}

/**
 * Why each of `resources` is asked of whoever a gadget is shared with, as a tree: what the gadget
 * reads itself first, then, under each gadget, agent and automation on the way to others
 * (`ObserverBindingNeed.paths`), what that puts in scope, and last what was only read in the past.
 * One reached more than one way is under each, and still one resource. The server's routes are
 * representative, not every one there is. Without routes, as a workspace's have none, it is the
 * resources as they were listed. `shared` names the gadget in a sentence.
 */
export const resourceTree = (resources: readonly ProtectedResource[], shared = 'this gadget'): ResourceTreeEntry[] => {
  const root = branch()
  for (const resource of resources) {
    for (const path of resource.needs.flatMap(({ paths }) => (paths?.length ? paths : [[]]))) {
      let at = root
      for (const step of path) {
        const key = stepKey(step)
        const next = at.steps.get(key) ?? { step, under: branch() }
        at.steps.set(key, next)
        at = next.under
      }
      at.resources.set(resource.key, resource)
    }
  }
  const entriesOf = ({ resources: read, steps }: Branch, owner: string): ResourceTreeEntry[] => [
    ...[...read.values()].map((resource) => ({ kind: 'resource' as const, resource })),
    ...[...steps].toSorted(([, a], [, b]) => STEP_RANK[a.step.type] - STEP_RANK[b.step.type]).map(([key, { step, under }]) => {
      const words = stepWords(step, owner)
      return { kind: 'reason' as const, key, ...words, entries: entriesOf(under, words.title) }
    }),
  ]
  return entriesOf(root, shared)
}

/** Names as a sentence lists them: "Google", "Google and Slack", "Google, Slack and GitHub". */
export const listed = (names: readonly string[]) =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
