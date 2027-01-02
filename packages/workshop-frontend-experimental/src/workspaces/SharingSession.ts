import type {
  AffectedCollaborator,
  AiChatMetadata,
  CollaboratorGrant,
  CollaboratorInfo,
  GatekeeperClient,
  GatekeeperVendorInfo,
  LinkAccess,
  ObserverBindingNeed,
  Overseer,
  PreflightShareResult,
  ShareLinkInfo,
  WorkpieceId,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { findGadget, type ListingOverseer } from '@/aside/gadgetLink'
import { appliesTo, grantOf, holdsOnlyView, linkTargetOf, removalOutcome, type GadgetAccess, type RemovalOutcome, type ShareTarget } from './sharingRules'

type Calls =
  | 'getMetadata'
  | 'listCollaborators'
  | 'listObserverRequirements'
  | 'preflightShare'
  | 'addCollaborator'
  | 'changeCollaboratorAccess'
  | 'previewRemoveCollaborator'
  | 'removeCollaborator'
  | 'listLinkPolicies'
  | 'setLinkPolicy'
  | 'listShareLinks'

/** The part of a gatekeeper stub that sharing uses when removing a protected resource. */
export type SharingGatekeeper = Pick<GatekeeperClient<unknown>, 'getId' | 'listChatsUsing' | 'remove'> & Disposable

/**
 * The part of a workspace's Overseer that sharing uses, its listing (for a shared gadget's link
 * id) among it, and the lease that must be disposed.
 */
export type SharingOverseer = Pick<Overseer, Calls> & ListingOverseer & Disposable & {
  getGatekeeperById(id: WorkpieceId): SharingGatekeeper
  /** Calls `callback` once the workspace can no longer be reached through this, such as when it restarted. */
  onRpcBroken(callback: (error: unknown) => void): void
}

/**
 * What is shared's link policy: what anyone signed in to the deployment who opens its address
 * gets, or nothing ("off"). It is what is shared's own, whoever set it.
 */
export type LinkState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'off' }
  /** `access` is what opening it gives: a workspace's "join", a gadget's use or only a view of its snapshot. */
  | { status: 'on'; access: LinkAccess }

export type SharingSnapshot =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | {
      status: 'ready'
      metadata: WorkspaceMetadata
      /**
       * Who it is shared with, the owner aside, in the server's order. Someone who can only use it
       * is not told, so for them there is nobody.
       */
      collaborators: CollaboratorInfo[]
      /** What someone it is shared with must have their own access to before they can open it, once read. */
      requirements?: ObserverBindingNeed[]
      /** Cached requirements stay visible while a reopened workspace checks them again. */
      requirementsSettled: boolean
      /** The services there are, to say which of those asks for a sign-in. Unknown until read. */
      vendors?: GatekeeperVendorInfo[]
      /** True when reading vendors failed (distinguishes settled-failed from still-loading). */
      vendorsFailed?: true
      /** Unknown to whoever cannot share it, and where it is not being shared. */
      link?: LinkState
      /**
       * A shared gadget's url id (`GadgetSummary.urlId`), which its link names it by, once read,
       * or why it could not be (`retryUrlId`).
       */
      urlId?: { status: 'ready'; urlId: string } | { status: 'failed'; message: string }
      /**
       * The share links made before link policies that still work (`listShareLinks()`), which
       * say who still came in by one, once read. Unknown to whoever can only use it.
       */
      shareLinks?: ShareLinkInfo[]
      /**
       * Why who it is shared with could not be read again after a change, which went through all
       * the same: who is listed is who was before it, until `retryCollaborators()` reads them.
       */
      collaboratorsStale?: string
    }

export type SharingSource = {
  /** Opens the workspace, on whichever connection is current. */
  open: () => SharingOverseer
  /**
   * For a dialog that shares it, rather than a page that lists who has it: what is shared (the
   * workspace, or one of its gadgets), whose link policy is read, and the services there are, for
   * what its connections ask of whoever it is shared with. Without it only the people are read.
   */
  sharing?: { target: ShareTarget; vendors: () => Promise<GatekeeperVendorInfo[]> }
}

const LOADING: SharingSnapshot = { status: 'loading' }
// After the workspace was lost, it is opened again after this.
const RETRY_DELAY = 1000

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Who a workspace is shared with, and the changes to it, while something that shows them is
 * there. Observable through `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 *
 * Nothing happens until `start()`, and `stop()` releases the workspace, so the pair is safe to run
 * twice in a row. Every change reads the people again once it is through, since one change can
 * narrow what others have, and the server says only whose; a change that went through stays
 * done when that read fails, which is said apart (`collaboratorsStale`).
 */
export class SharingSession {
  #snapshot: SharingSnapshot = LOADING
  #listeners = new Set<() => void>()
  #overseer: SharingOverseer | undefined
  // Bumped by every start() and stop(), so a read from an earlier one can tell it is stale.
  #run = 0
  #retry: ReturnType<typeof setTimeout> | undefined
  // Abandons the run's lookup of a gadget's url id, whose listing may never finish once the
  // workspace is let go.
  #left: AbortController | undefined

  constructor(private readonly source: SharingSource) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  getSnapshot = () => this.#snapshot

  #publish(snapshot: SharingSnapshot) {
    this.#snapshot = snapshot
    for (const listener of this.#listeners) listener()
  }

  #update(change: Partial<Extract<SharingSnapshot, { status: 'ready' }>>) {
    if (this.#snapshot.status === 'ready') this.#publish({ ...this.#snapshot, ...change })
  }

  start() {
    this.stop()
    const run = this.#run
    if (this.source.sharing) this.#update({ requirementsSettled: false })
    const overseer = this.source.open()
    this.#overseer = overseer
    this.#left = new AbortController()
    overseer.onRpcBroken(() => {
      if (run !== this.#run) return
      // What is shown stays up while the workspace is opened again.
      this.#retry = setTimeout(() => this.start(), RETRY_DELAY)
    })
    void this.#load(run, overseer)
  }

  stop() {
    this.#run++
    clearTimeout(this.#retry)
    this.#left?.abort()
    this.#left = undefined
    this.#overseer?.[Symbol.dispose]()
    this.#overseer = undefined
  }

  async #load(run: number, overseer: SharingOverseer) {
    let metadata: WorkspaceMetadata
    let collaborators: CollaboratorInfo[]
    try {
      metadata = await overseer.getMetadata()
      // Someone who can only use it may not ask who else can.
      collaborators = metadata.role === 'use' ? [] : await overseer.listCollaborators()
    } catch (error) {
      if (run !== this.#run) return
      if (this.#snapshot.status === 'ready') this.#update({ requirementsSettled: true })
      else this.#publish({ status: 'failed', message: messageOf(error) })
      return
    }
    if (run !== this.#run) return
    const before = this.#snapshot.status === 'ready' ? this.#snapshot : undefined
    const { sharing } = this.source
    const shares = sharing !== undefined && metadata.role !== 'use'
    this.#publish({
      status: 'ready',
      metadata,
      collaborators,
      requirements: before?.requirements,
      requirementsSettled: false,
      vendors: before?.vendors,
      link: shares ? before?.link ?? { status: 'loading' } : undefined,
      urlId: before?.urlId,
      shareLinks: before?.shareLinks,
    })
    if (before?.urlId?.status !== 'ready') this.#loadUrlId(run, overseer)
    // Someone who can only use it may not ask which there are either.
    if (metadata.role !== 'use') this.#loadShareLinks(run, overseer)
    if (!shares) return
    // None of these holds up the people, and none failing stops anyone being added.
    overseer.listObserverRequirements(grantOf(sharing.target)).then(
      (requirements) => { if (run === this.#run) this.#update({ requirements, requirementsSettled: true }) },
      () => { if (run === this.#run) this.#update({ requirementsSettled: true }) },
    )
    if (!before?.vendors) {
      sharing.vendors().then(
        (vendors) => { if (run === this.#run) this.#update({ vendors, vendorsFailed: undefined }) },
        () => { if (run === this.#run) this.#update({ vendorsFailed: true }) },
      )
    }
    void this.#loadLink(run, overseer, sharing)
  }

  // A shared gadget's url id, which Copy link needs, from the listing of the workspace already
  // open, rather than opening it again, which would verify the viewer's access all over. Whoever
  // only uses the gadget copies its link too.
  #loadUrlId(run: number, overseer: SharingOverseer) {
    const target = this.source.sharing?.target
    if (target?.kind !== 'gadget') return
    this.#update({ urlId: undefined })
    findGadget(overseer, ({ id }) => id === target.gadgetId, this.#left?.signal).then(
      (found) => {
        if (run === this.#run) this.#update({ urlId: found ? { status: 'ready', urlId: found.urlId } : { status: 'failed', message: 'It is no longer one of the workspace’s gadgets.' } })
      },
      (error: unknown) => {
        if (run === this.#run) this.#update({ urlId: { status: 'failed', message: messageOf(error) } })
      },
    )
  }

  /** Reads a shared gadget's url id again, after it could not be. */
  retryUrlId() {
    if (this.#overseer) this.#loadUrlId(this.#run, this.#overseer)
  }

  async #loadLink(run: number, overseer: SharingOverseer, { target }: NonNullable<SharingSource['sharing']>) {
    try {
      const policy = (await overseer.listLinkPolicies()).find((each) => appliesTo(each.target, target))
      if (run === this.#run) this.#update({ link: policy ? { status: 'on', access: policy.access } : { status: 'off' } })
    } catch {
      if (run === this.#run) this.#update({ link: { status: 'failed' } })
    }
  }

  // Until read, or where they could not be, no share link is said to have let anyone in.
  #loadShareLinks(run: number, overseer: SharingOverseer) {
    overseer.listShareLinks().then(
      (shareLinks) => { if (run === this.#run) this.#update({ shareLinks }) },
      () => {},
    )
  }

  // Reads who it is shared with again after a change, keeping what is shown up meanwhile. Never
  // fails: the change is through either way, so a failed read is only said (`collaboratorsStale`).
  async #reloadPeople() {
    const overseer = this.#overseer
    if (!overseer) return
    const run = this.#run
    try {
      const collaborators = await overseer.listCollaborators()
      if (run === this.#run) this.#update({ collaborators, collaboratorsStale: undefined })
    } catch (error) {
      if (run === this.#run) this.#update({ collaboratorsStale: messageOf(error) })
    }
  }

  /** Reads who it is shared with again, after that failed following a change (`collaboratorsStale`). */
  retryCollaborators() {
    void this.#reloadPeople()
  }

  #require() {
    if (!this.#overseer) throw new Error('Sharing has not started.')
    return this.#overseer
  }

  // A gadget's people are taken off it alone, and a workspace's off all of it.
  #gadgetId() {
    const target = this.source.sharing?.target
    return target?.kind === 'gadget' ? target.gadgetId : undefined
  }

  /**
   * Shares it with `username`: the workspace, to edit, or the gadget, to use or, for `access`
   * "view", only to view. Resolves to who they are, or to nothing when there is no such account.
   * Sharing never narrows what someone has, so whoever could use a gadget still can once given a
   * view of it. The people are read again before it resolves, so they are listed by then, unless
   * that read fails (`collaboratorsStale`).
   */
  async invite(username: string, access: GadgetAccess = 'use'): Promise<CollaboratorInfo | null> {
    const target = this.source.sharing?.target ?? { kind: 'workspace' }
    const person = await this.#require().addCollaborator(username, grantOf(target, access))
    if (person) await this.#reloadPeople()
    return person
  }

  /**
   * Sets what someone has of the gadget shared: its use, given by the viewer beside whatever
   * else gives it, or only a view, which narrows the viewer's own edges of its use (the owner's:
   * all of them) in place. Resolves to what they have of it then, as the server says whose access
   * narrowed: still its use, where narrowing left them it through someone else's share. The
   * people are read again whatever came of it, before it resolves.
   */
  async changeAccess(profileId: string, access: GadgetAccess): Promise<GadgetAccess> {
    const gadgetId = this.#gadgetId()
    if (gadgetId === undefined) throw new Error('Only a gadget is shared to use or to view.')
    const narrowed = await this.#require().changeCollaboratorAccess(profileId, gadgetId, access).finally(() => this.#reloadPeople())
    if (access === 'use') return 'use'
    // Not among them, nothing of theirs narrowed: another's share still gives them its use.
    const after = narrowed.find(({ profile }) => profile.id === profileId)?.newAccess
    return after && holdsOnlyView(after, gadgetId) ? 'view' : 'use'
  }

  /** What taking someone's access away would do: what is left to them, and who else would lose it. */
  async previewRemoval(profileId: string): Promise<RemovalOutcome> {
    return removalOutcome(profileId, await this.#require().previewRemoveCollaborator(profileId, this.#gadgetId()))
  }

  /**
   * Takes someone's access away, to the gadget shared or else to all of it: the owner's taking
   * cuts every way they have it, the link's included, anyone else's only what they gave. Those who
   * have it only through them lose it too, apart from `keep`, who keep what they would have lost
   * as the viewer's. Resolves to whose access narrowed: nobody's, when they still have it some
   * other way.
   */
  async remove(profileId: string, keep: string[]): Promise<AffectedCollaborator[]> {
    const removed = await this.#require().removeCollaborator(profileId, keep, this.#gadgetId())
    await this.#reloadPeople()
    return removed
  }

  /** Advisory pre-share access check for `recipientEmails` under `grant`. */
  async preflightShare(recipientEmails: string[], grant: CollaboratorGrant): Promise<PreflightShareResult> {
    return this.#require().preflightShare(recipientEmails, grant)
  }

  /**
   * Lists the chats that read data through any of `gatekeeperIds`, deduplicated by chat id.
   * The resource can't be removed while any remains: the user deletes them first.
   */
  async chatsUsingResource(gatekeeperIds: readonly WorkpieceId[]): Promise<Pick<AiChatMetadata, 'id' | 'title'>[]> {
    const overseer = this.#require()
    const chats = new Map<number, Pick<AiChatMetadata, 'id' | 'title'>>()
    for (const id of gatekeeperIds) {
      // Disposed by hand: `using` is not lowered for every browser this runs in.
      const gatekeeper = overseer.getGatekeeperById(id)
      try {
        for (const chat of await gatekeeper.listChatsUsing()) {
          if (!chats.has(chat.id)) chats.set(chat.id, { id: chat.id, title: chat.title })
        }
      } finally {
        gatekeeper[Symbol.dispose]()
      }
    }
    return [...chats.values()]
  }

  /**
   * Removes the connections in `gatekeeperIds` from the workspace. The server refuses while a chat
   * that read through one remains (see `chatsUsingResource`); chats are never deleted here. Verifies
   * each connection exists before removing any. Refreshes the workspace's observer requirements
   * and metadata afterward.
   */
  async removeResource(gatekeeperIds: readonly WorkpieceId[]): Promise<void> {
    const overseer = this.#require()
    const run = this.#run
    const stubs = gatekeeperIds.map((id) => overseer.getGatekeeperById(id))
    let touched = false
    try {
      await Promise.all(stubs.map((stub) => stub.getId()))
      for (const stub of stubs) {
        await stub.remove()
        touched = true
      }
    } finally {
      for (const stub of stubs) stub[Symbol.dispose]()
      if (touched && run === this.#run) {
        const target = this.source.sharing?.target ?? { kind: 'workspace' }
        await Promise.all([
          overseer.listObserverRequirements(grantOf(target)).then(
            (requirements) => { if (run === this.#run) this.#update({ requirements, requirementsSettled: true }) },
            () => {},
          ),
          overseer.getMetadata().then(
            (metadata) => { if (run === this.#run) this.#update({ metadata }) },
            () => {},
          ),
        ])
      }
    }
  }

  /**
   * Sets what what is shared's link gives: nothing ("off"), or what is shared, a workspace to
   * join, a gadget for its use or only a view. Whoever came in by it keeps what it gave them,
   * turned off or narrowed, as the viewer's invitation (`"everyone"`, decided by the server in the
   * same step as the change): they are listed with the rest and taken off one at a time, never all
   * at once by a switch. A failure leaves the link as it was; once the change is through, it is
   * shown as it is, whether or not the people can then be read again.
   */
  async setLink(access: LinkAccess | 'off') {
    const snapshot = this.#snapshot
    const sharing = this.source.sharing
    if (snapshot.status !== 'ready' || !snapshot.link || !sharing) return
    const { link } = snapshot
    if (link.status === 'loading' || link.status === 'failed') return
    if (access === (link.status === 'on' ? link.access : 'off')) return
    const run = this.#run
    await this.#require().setLinkPolicy(linkTargetOf(sharing.target), access === 'off' ? null : access, 'everyone')
    if (run === this.#run) this.#update({ link: access === 'off' ? { status: 'off' } : { status: 'on', access } })
    await this.#reloadPeople()
  }
}
