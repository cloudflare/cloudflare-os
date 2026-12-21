import type {
  AffectedCollaborator,
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  LinkAccess,
  ObserverBindingNeed,
  PermissionEdge,
  ObserverBindingPathStep,
  ShareLinkInfo,
  ShareTarget as LinkTarget,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { resolveBindingResource } from '@gadgets/workshop-shared/gatekeeper'
import { gadgetLinkOfPath, parseItemPageId } from '@/aside/asideItems'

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
  /** The owner alone can add people (`ownerInvitesOnly`), and every link is off. */
  ownerOnly: boolean
}

export const shareStanding = (metadata: WorkspaceMetadata, viewer: AiChatAuthorInfo): ShareStanding => {
  const isOwner = metadata.owner === undefined
  const ownerOnly = metadata.ownerInvitesOnly === true
  return {
    owner: metadata.owner ?? viewer,
    isOwner,
    canShare: metadata.role !== 'use' && (isOwner || !ownerOnly),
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

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** What an edge gives, the server's way: an edge from before roles gives the workspace. */
export const grantOfEdge = (edge: PermissionEdge): CollaboratorGrant =>
  edge.role !== 'use' || edge.gadgetId === undefined ? 'workspace' : edge.mode === 'view' ? { gadgetId: edge.gadgetId, mode: 'view' } : { gadgetId: edge.gadgetId }

/** Whether `held` gives all `grant` does: the workspace gives every gadget, and a gadget's use its view. */
const grantCovers = (held: CollaboratorGrant, grant: CollaboratorGrant) =>
  held === 'workspace' || (grant !== 'workspace' && held.gadgetId === grant.gadgetId && (held.mode !== 'view' || grant.mode === 'view'))

const isOwnEdge = (edge: PermissionEdge, viewerId: string) => edge.type === 'user' && sameId(edge.sharer, viewerId)

/**
 * Whether the viewer sharing `target` with `person`, for `access`, would record nothing, as the
 * server decides it: when one of the viewer's own edges to them already gives as much. Another's
 * edge, or a link's, never counts: the viewer's would stand beside it, lasting when it goes.
 */
export const alreadyInvited = (person: CollaboratorInfo, target: ShareTarget, access: GadgetAccess, viewerId: string) => {
  const grant = grantOf(target, access)
  return person.addedBy.some((edge) => isOwnEdge(edge, viewerId) && grantCovers(grantOfEdge(edge), grant))
}

/**
 * Whether the viewer may take someone's access to `target` away: the owner may take anyone's, and
 * anyone else only what they gave themselves, as the server severs it, even once they may no
 * longer share (`ownerInvitesOnly`). Whoever can only use it is shown nobody to take away.
 */
export const canRemove = (person: CollaboratorInfo, target: ShareTarget, standing: Pick<ShareStanding, 'isOwner'>, viewerId: string) =>
  standing.isOwner || person.addedBy.some((edge) => isOwnEdge(edge, viewerId) &&
    (target.kind !== 'gadget' || (edge.role === 'use' && edge.gadgetId === target.gadgetId)))

/**
 * Whether the viewer may narrow someone's use of a gadget to a view: the owner may anyone's, and
 * anyone else who can share only where they gave that use themselves.
 */
export const canNarrow = (person: CollaboratorInfo, gadgetId: number, standing: Pick<ShareStanding, 'isOwner' | 'canShare'>, viewerId: string) =>
  standing.canShare && (standing.isOwner || person.addedBy.some((edge) =>
    isOwnEdge(edge, viewerId) && edge.role === 'use' && edge.gadgetId === gadgetId && edge.mode !== 'view'))

/**
 * Why sharing `target` with `userId` would change nothing, if it would not (`alreadyInvited`).
 * The server takes a grant someone already has without complaint, and a typed name gets past any
 * search's exclusions, so this is asked first. Someone who uses some of its gadgets may still be
 * let edit, and whoever another let in be given the viewer's own edge beside theirs.
 */
export const inviteRefusal = (userId: string, target: ShareTarget, owner: AiChatAuthorInfo, viewerId: string, collaborators: readonly CollaboratorInfo[], access: GadgetAccess = 'use') => {
  if (sameId(owner.id, userId)) return `${owner.name} owns this workspace.`
  const existing = collaborators.find(({ profile }) => sameId(profile.id, userId))
  if (!existing || !alreadyInvited(existing, target, access, viewerId)) return undefined
  if (existing.access.role === 'build') return `${existing.profile.name} is already a member of this workspace.`
  if (target.kind !== 'gadget') return undefined
  return `${existing.profile.name} can already ${holdsOnlyView(existing.access, target.gadgetId) ? 'view' : 'use'} ${target.title}.`
}

/**
 * How one edge let someone in, as their row says it: who invited them (the viewer as "you";
 * `names` by profile id), the link, or a share link made before links had policies.
 */
export const edgeWords = (edge: PermissionEdge, names: ReadonlyMap<string, string>, viewerId: string) =>
  edge.type === 'link' ? 'Joined through link'
    : edge.type === 'shareKey' ? 'Joined with a share link'
    : `Invited by ${sameId(edge.sharer, viewerId) ? 'you' : names.get(edge.sharer) ?? edge.sharer}`

/**
 * The address a link to `target` is, on `origin`, the app's own, and with nothing else of it: the
 * address is the link, and its policy says who it lets in. It names what it opens by its url id
 * (`urlId`) alone, and is unknown until that is: a workspace's is its page
 * (`/workspace/<urlId>`, by `WorkspaceMetadata.urlId`, which it tells whoever builds in it),
 * never by its id, which its policy lets no one in by; a gadget's is the gadget alone
 * (`/gadget/<urlId>`, by `GadgetSummary.urlId`), with nothing of its workspace, the same page in
 * this app and the old one, so that the link works for whoever is served either, and opens that
 * gadget alone whatever else of its workspace they are given later. Its own page here (`/app/`,
 * `/library/`) is unknown to the old one.
 */
export const sharedPage = (origin: string, target: ShareTarget, urlId: string | undefined) =>
  urlId === undefined ? undefined
    : new URL(target.kind === 'gadget' ? `/gadget/${urlId}` : `/workspace/${urlId}`, origin).href

/**
 * What a byline weighs someone's edges against, as only some still give what they say: the
 * server keeps an invitation from whoever has since stopped editing, which gives nothing until
 * they edit again, and a revoked share link's edges.
 */
export type GrantSources = Pick<ShareStanding, 'owner' | 'ownerOnly'> & {
  /** Who it is shared with: an invitation, or a share link, gives what it says while its maker edits it. */
  collaborators: readonly CollaboratorInfo[]
  /** The share links made before link policies that still work (`listShareLinks()`); until read, none is said. */
  shareLinks: readonly ShareLinkInfo[] | undefined
}

// Whether `id`, who invited someone or made a share link, still gives what they gave: the owner
// does, and whoever edits it.
const sourceConfers = (id: string, { owner, collaborators }: GrantSources) =>
  sameId(id, owner.id) || collaborators.some(({ profile, access }) => sameId(profile.id, id) && access.role === 'build')

// Whether an edge still gives what it says. Once only the owner may let anyone in, only their
// invitations do: no link, and nobody else's.
const edgeConfers = (edge: PermissionEdge, sources: GrantSources) => {
  if (edge.type === 'user') return sources.ownerOnly ? sameId(edge.sharer, sources.owner.id) : sourceConfers(edge.sharer, sources)
  if (sources.ownerOnly) return false
  if (edge.type === 'link') return true
  const link = sources.shareLinks?.find(({ linkId }) => linkId === edge.keyId)
  return link !== undefined && sourceConfers(link.createdBy.id, sources)
}

/**
 * How someone came to have what is shared, as their row says it under their name: each way of
 * their edges to it that still gives it (`sources`), invitations first (`edgeWords`). Their edges
 * to anything else are not said. Undefined where none.
 */
export const howAdmitted = (person: CollaboratorInfo, target: ShareTarget, sources: GrantSources, names: ReadonlyMap<string, string>, viewerId: string) => {
  const rank = { user: 0, link: 1, shareKey: 2 }
  const words = person.addedBy
    .filter((edge) => appliesTo(grantOfEdge(edge), target) && edgeConfers(edge, sources))
    .toSorted((a, b) => rank[a.type] - rank[b.type])
    .map((edge) => edgeWords(edge, names, viewerId))
  return words.length ? [...new Set(words)].join(', ') : undefined
}

const SHARE = 'share='

/** The key a shared link carries in its fragment (`#share=…`), if it carries one. */
export const shareKeyOf = (hash: string) => {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  return fragment.startsWith(SHARE) && fragment.length > SHARE.length ? decodeURIComponent(fragment.slice(SHARE.length)) : undefined
}

/**
 * The workspace a page's path is in, which is the one the page shows, as the path names it: a
 * workspace's own pages, by its id or its url id (`workspaceUrlIds`), and an item's (`/app/`,
 * `/library/`), which name it first, by its id. Nothing for a link page (`gadgetLinkOfPath`),
 * which says nothing of its workspace, nor for a path with malformed escapes.
 */
export const workspaceOfPath = (pathname: string) => {
  const [first, second] = pathname.split('/').filter(Boolean)
  if (second === undefined) return undefined
  let id: string
  try {
    id = decodeURIComponent(second)
  } catch {
    return undefined
  }
  if (first === 'workspace') return id
  if (first === 'app' || first === 'library') return parseItemPageId(id)?.workspaceId
  return undefined
}

/**
 * What a page's path opens: one gadget alone, on a link page, by its url id (`gadgetLinkOfPath`),
 * else the workspace the page is in, as the path names it (`workspaceOfPath`).
 */
export const openedByPath = (pathname: string): { gadget: string } | { workspace: string } | undefined => {
  const gadget = gadgetLinkOfPath(pathname)
  if (gadget !== undefined) return { gadget }
  const workspace = workspaceOfPath(pathname)
  return workspace === undefined ? undefined : { workspace }
}

/** What taking someone's access away would do, from the server's preview of it. */
export type RemovalOutcome = {
  /**
   * What is left to them: nothing, only using some of its gadgets (they still have those some
   * other way), or all they had, as they have it some other way too.
   */
  left: 'nothing' | 'use' | 'unchanged'
  /** Those who have it only through them, who lose it too unless kept. */
  dependents: AffectedCollaborator[]
}

export const removalOutcome = (profileId: string, affected: readonly AffectedCollaborator[]): RemovalOutcome => {
  const target = affected.find(({ profile }) => profile.id === profileId)
  return {
    left: !target ? 'unchanged' : target.newAccess === null ? 'nothing' : 'use',
    dependents: affected.filter(({ profile }) => profile.id !== profileId),
  }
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
  ownerOnly?: boolean
  /** False when every backing connection is ambient (auto-provisioned, cannot be removed). */
  removable?: boolean
  service: { name: string; logoUrl?: string; color?: string }
  /** Shown in place of the service's name: what the admin connection asks of whoever is added. */
  detail?: string
  /** The whole of what `detail` shortens, shown over it. */
  detailInFull?: string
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
  const byId = new Map(vendors.map((vendor) => [vendor.id.toLowerCase(), vendor]))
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
    if (!every && (!known || known.description.autoProvisionsAccount)) continue
    const vendor = known?.description ?? { displayName: need.vendorId, logo: undefined, color: undefined }
    const resource = known && resolveBindingResource(known.supportedResources, need)
    const service = resource?.icon ? { name: vendor.displayName, logoUrl: resource.icon.url }
      : { name: vendor.displayName, logoUrl: vendor.logo?.url, color: vendor.color }
    const key = resourceIdentity(need)
    const listed = resources.get(key)
    if (listed) {
      if (resource?.ownerOnly) listed.ownerOnly = true
      if (!need.ambient) listed.removable = true
      if (resource?.icon) listed.service = service
      if (!listed.needs.some(({ gatekeeperId }) => gatekeeperId === need.gatekeeperId)) listed.needs.push(need)
      continue
    }
    resources.set(key, {
      key,
      title: need.resourceTitle || vendor.displayName,
      ...(need.resourceUrl ? { url: need.resourceUrl } : {}),
      vendorId: need.vendorId,
      ownerOnly: resource?.ownerOnly,
      removable: !need.ambient,
      service,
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
