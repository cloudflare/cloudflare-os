import type {
  AffectedCollaborator,
  AiChatAuthorInfo,
  CollaboratorAccess,
  CollaboratorGrant,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  ObserverBindingNeed,
  ObserverBindingPathStep,
  ShareTarget as ServerTarget,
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
  /** The owner alone can add people (`ownerInvitesOnly`), which a link cannot get round either. */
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

/** What is shared, the server's way, as an access request names it: the workspace, or one gadget. */
export const serverTargetOf = (target: ShareTarget): ServerTarget =>
  target.kind === 'gadget' ? { gadgetId: target.gadgetId } : 'workspace'

/** Whether what the server names (an access request's target) is `target`. */
export const appliesTo = (what: ServerTarget, target: ShareTarget) =>
  target.kind === 'gadget' ? what !== 'workspace' && what.gadgetId === target.gadgetId : what === 'workspace'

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

/**
 * Whether the viewer may take someone's access away: the owner may take anyone's, and anyone else
 * who can share only what they gave themselves.
 */
export const canChange = (person: CollaboratorInfo, standing: ShareStanding, viewerId: string) =>
  standing.isOwner || (standing.canShare && person.addedBy.some((edge) => edge.type === 'user' && edge.sharer === viewerId))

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

const SHARE = 'share='

/**
 * The page a link to `target` lets people in to, given `page`, the one it is shared from, and
 * `urlId`, what its address names it by, once that is known. A gadget's is the gadget alone
 * (`/gadget/<urlId>`), named by its url id (`GadgetSummary.urlId`), with nothing of its
 * workspace, the same page in this app and the old one, so that the link works for whoever is
 * served either, and opens that gadget alone whatever else of its workspace they are given later;
 * unknown until that id is. Its own page here (`/app/`, `/library/`) is unknown to the old one.
 * A workspace's is its own page, named by its url id (`WorkspaceMetadata.urlId`, which it tells
 * whoever builds in it) rather than its id, once it has said it; until then, `page` as it is.
 */
export const sharedPage = (page: string, target: ShareTarget, urlId: string | undefined) =>
  urlId === undefined ? (target.kind === 'gadget' ? undefined : page)
    : new URL(target.kind === 'gadget' ? `/gadget/${urlId}` : `/workspace/${urlId}`, page).href

/**
 * An address that lets whoever opens it in: `page`, with the link's key in its fragment, which a
 * browser never sends to a server.
 */
export const withShareKey = (page: string, key: string) => {
  const url = new URL(page)
  url.hash = `${SHARE}${key}`
  return url.href
}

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

/** Who added someone, by name, as the removal's list says it: "Ada, Grace", or by a link. */
export const invitedBy = (person: AffectedCollaborator, names: ReadonlyMap<string, string>) =>
  person.addedBy.filter((edge) => edge.type === 'user').map((edge) => names.get(edge.sharer) ?? edge.sharer).join(', ') || 'A link'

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
