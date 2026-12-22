import type {
  AccessRequestInfo,
  AffectedCollaborator,
  AiChatMetadata,
  CollaboratorGrant,
  CollaboratorInfo,
  GatekeeperClient,
  GatekeeperVendorInfo,
  ObserverBindingNeed,
  Overseer,
  PreflightShareResult,
  WorkpieceId,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES } from '@gadgets/workshop-shared/api'
import { findGadget, type ListingOverseer } from '@/aside/gadgetLink'
import { grantOf, holdsOnlyView, removalOutcome, serverTargetOf, withShareKey, type GadgetAccess, type RemovalOutcome, type ShareTarget } from './sharingRules'

type Calls =
  | 'getMetadata'
  | 'listCollaborators'
  | 'listObserverRequirements'
  | 'preflightShare'
  | 'addCollaborator'
  | 'previewRemoveCollaborator'
  | 'removeCollaborator'
  | 'listShareLinks'
  | 'createShareLink'
  | 'newShareLinkKey'
  | 'revokeShareLink'
  | 'previewRevokeShareLink'
  | 'changeDefaultShareLink'
  | 'listAccessRequests'
  | 'approveAccessRequest'
  | 'denyAccessRequest'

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
 * The viewer's own link to what is shared: whether anyone who can sign in to the deployment gets
 * what sharing it gives from its address. On, it carries a key only when it was just turned on;
 * otherwise Copy link mints one (see `linkToCopy`).
 */
export type LinkState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'off' }
  /** `access` is what a gadget's link gives: its use, or only a view of its snapshot. */
  | { status: 'on'; linkId: string; access: GadgetAccess; key?: string }

export type SharingSnapshot =
  | { status: 'loading' }
  /** `refused` where the workspace does not let the viewer in (`workspaceAccessDenied`), who may ask for access. */
  | { status: 'failed'; message: string; refused?: true }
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
       * Who asked for access to what is shared (the workspace, or the gadget), first asked first,
       * once read. Someone who can only use it is not told, and nor is anyone where they could not be read.
       */
      requests?: AccessRequestInfo[]
    }

export type SharingSource = {
  /** Opens the workspace, on whichever connection is current. */
  open: () => SharingOverseer
  /**
   * For a dialog that shares it, rather than a page that lists who has it: what is shared (the
   * workspace, or one of its gadgets), and the services there are, for what its connections ask
   * of whoever it is shared with. Without it only the people are read. `viewerId` is the viewer's
   * profile id, whose own link is the one shown.
   */
  sharing?: { target: ShareTarget; viewerId: string; vendors: () => Promise<GatekeeperVendorInfo[]> }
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
 * narrow what others have, and the server says only whose.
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
      const refused = getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied
      // What is shown stays up through a failure that may pass, but not once the viewer is refused,
      // as when they were removed: what they were shown is no longer theirs to see.
      if (this.#snapshot.status === 'ready' && !refused) this.#update({ requirementsSettled: true })
      else this.#publish({ status: 'failed', message: messageOf(error), ...(refused ? { refused: true as const } : {}) })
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
      // Someone who can only use it is not told who asked, as they are not told who has it.
      requests: metadata.role === 'use' ? undefined : before?.requests,
    })
    if (before?.urlId?.status !== 'ready') this.#loadUrlId(run, overseer)
    if (metadata.role !== 'use') void this.#loadRequests(run, overseer)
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

  async #loadLink(run: number, overseer: SharingOverseer, { target, viewerId }: NonNullable<SharingSource['sharing']>) {
    try {
      // The viewer's default link granting `target`: that gadget, or the whole workspace to build.
      const own = (await overseer.listShareLinks()).find((link) =>
        link.default === true &&
        link.createdBy.id.toLowerCase() === viewerId.toLowerCase() &&
        (target.kind === 'gadget'
          ? link.gadgetId === target.gadgetId
          : (link.role ?? 'build') === 'build' && link.gadgetId === undefined && link.gadgets === undefined))
      if (run === this.#run) this.#update({ link: own ? { status: 'on', linkId: own.linkId, access: own.mode ?? 'use' } : { status: 'off' } })
    } catch {
      if (run === this.#run) this.#update({ link: { status: 'failed' } })
    }
  }

  /**
   * The address Copy link copies: `page`, the one a link to what is shared lets people in to,
   * while the viewer's own link is off, or else the link with a key, minted now unless the link
   * was just turned on and came with one. Refused while the page is unknown.
   */
  async linkToCopy(page: string | undefined): Promise<string> {
    const snapshot = this.#snapshot
    if (page === undefined) throw new Error('The address to share is not known yet.')
    const link = snapshot.status === 'ready' ? snapshot.link : undefined
    if (link?.status !== 'on') return page
    const key = link.key ?? (await this.#require().newShareLinkKey(link.linkId)).key
    return withShareKey(page, key)
  }

  // Who asked for access to what is shared. Failing, they are not shown, and nothing else stops.
  async #loadRequests(run: number, overseer: SharingOverseer) {
    try {
      const requests = await overseer.listAccessRequests(serverTargetOf(this.#target()))
      if (run === this.#run) this.#update({ requests })
    } catch {
      if (run === this.#run) this.#update({ requests: undefined })
    }
  }

  /**
   * Reads who asked for access again, as a page coming back to them does, keeping what is shown up
   * meanwhile. Nothing until it has been read once, which reads them anyway, nor for someone who
   * can only use it.
   */
  refreshRequests() {
    const snapshot = this.#snapshot
    if (!this.#overseer || snapshot.status !== 'ready' || snapshot.metadata.role === 'use') return
    void this.#loadRequests(this.#run, this.#overseer)
  }

  /**
   * Reads who it is shared with again, keeping what is shown up meanwhile. Who asked for access
   * is read again too, as giving someone access ends their request.
   */
  async #reloadPeople() {
    const overseer = this.#require()
    const run = this.#run
    const asked = this.#snapshot.status === 'ready' && this.#snapshot.metadata.role !== 'use'
    const [collaborators] = await Promise.all([overseer.listCollaborators(), asked && this.#loadRequests(run, overseer)])
    if (run === this.#run) this.#update({ collaborators })
  }

  #target(): ShareTarget {
    return this.source.sharing?.target ?? { kind: 'workspace' }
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
   * view of it. The people are read again before it resolves, so they are listed by then.
   */
  async invite(username: string, access: GadgetAccess = 'use'): Promise<CollaboratorInfo | null> {
    const target = this.#target()
    const person = await this.#require().addCollaborator(username, grantOf(target, access))
    if (person) await this.#reloadPeople()
    return person
  }

  /**
   * Changes what someone has of the gadget shared, and resolves to what they have after: its use,
   * given, or only a view. Sharing never narrows, so going down to a view takes away the viewer's
   * grants of the gadget and gives the view in one call (`keepView`), which the restart that
   * narrowing schedules cannot come between; they keep its use where someone else gave it to them.
   */
  async changeAccess(profileId: string, access: GadgetAccess): Promise<GadgetAccess> {
    const gadgetId = this.#gadgetId()
    if (gadgetId === undefined) throw new Error('Only a gadget is shared to use or to view.')
    const overseer = this.#require()
    let held: GadgetAccess
    try {
      if (access === 'view') {
        const narrowed = await overseer.removeCollaborator(profileId, [], gadgetId, true)
        held = narrowed.some(({ profile }) => profile.id === profileId) ? 'view' : 'use'
      } else {
        const person = await overseer.addCollaborator(profileId, grantOf({ kind: 'gadget', gadgetId, title: '' }, access))
        held = person && holdsOnlyView(person.access, gadgetId) ? 'view' : 'use'
      }
    } finally {
      // Whatever came of it, what is listed is what there is.
      await this.#reloadPeople().catch(() => {})
    }
    return held
  }

  /** What taking someone's access away would do: what is left to them, and who else would lose it. */
  async previewRemoval(profileId: string): Promise<RemovalOutcome> {
    return removalOutcome(profileId, await this.#require().previewRemoveCollaborator(profileId, this.#gadgetId()))
  }

  /**
   * Takes someone's access away, to the gadget shared or else to all of it, and that of those who
   * have it only through them apart from `keep`, who keep what they would have lost. Resolves to
   * whose access narrowed: nobody's, when they still have it some other way.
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
   * Lets in whoever asked for access to what is shared: invites them as the viewer, to edit the
   * workspace, or to use the gadget or, for `access` "view", only to view it. `requestId` is the
   * request as it was listed, which is refused once it is no longer pending. Resolves to who they
   * are now; the people, and who asked, are read again before it does, and who asked even when it
   * is refused, as the request it names may have changed or gone.
   */
  async approve(profileId: string, requestId: string, access: GadgetAccess = 'use'): Promise<CollaboratorInfo> {
    const overseer = this.#require()
    const run = this.#run
    let person: CollaboratorInfo
    try {
      person = await overseer.approveAccessRequest(profileId, requestId, grantOf(this.#target(), access))
    } catch (error) {
      await this.#loadRequests(run, overseer)
      throw error
    }
    await this.#reloadPeople()
    return person
  }

  /**
   * Turns down someone's request for access to what is shared (`requestId`, as it was listed), which
   * they are not told: they may ask again. Resolves whether it was: not where that request is no
   * longer pending, as when it was answered and they asked again, and nothing comes of it.
   */
  async deny(profileId: string, requestId: string): Promise<boolean> {
    const overseer = this.#require()
    const run = this.#run
    try {
      return await overseer.denyAccessRequest(profileId, requestId, serverTargetOf(this.#target()))
    } finally {
      await this.#loadRequests(run, overseer)
    }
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
        const target = this.#target()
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
   * Sets what the viewer's own link gives: nothing ("off"), or what is shared, a gadget for its
   * use or only a view. Turned off, it stops letting anyone in, but whoever already came in by it
   * keeps what it gave them: they are listed with the rest and taken off one at a time, never all
   * at once by a switch. Changed from one to the other, the server swaps the old link for the new
   * one in one step (`changeDefaultShareLink`), keeping everyone who came in by the old one, so a
   * failure leaves the old link as it was rather than two of them.
   */
  async setLink(access: GadgetAccess | 'off') {
    const snapshot = this.#snapshot
    const sharing = this.source.sharing
    if (snapshot.status !== 'ready' || !snapshot.link || !sharing) return
    const { link } = snapshot
    if (link.status === 'loading' || link.status === 'failed') return
    if (access === (link.status === 'on' ? link.access : 'off')) return
    const overseer = this.#require()
    const run = this.#run
    if (link.status !== 'on') {
      if (access === 'off') return
      const { key, linkId } = await overseer.createShareLink(grantOf(sharing.target, access), undefined, { default: true })
      if (run === this.#run) this.#update({ link: { status: 'on', linkId, access, key } })
      return
    }
    if (access === 'off') {
      await overseer.revokeShareLink(link.linkId, 'everyone')
      if (run === this.#run) this.#update({ link: { status: 'off' } })
    } else {
      // The change takes a list, not "everyone": whoever the old link would leave narrower keeps it.
      const keep = (await overseer.previewRevokeShareLink(link.linkId)).map(({ profile }) => profile.id)
      const { key, linkId } = await overseer.changeDefaultShareLink(link.linkId, grantOf(sharing.target, access), keep)
      if (run === this.#run) this.#update({ link: { status: 'on', linkId, access, key } })
    }
    await this.#reloadPeople()
  }
}
