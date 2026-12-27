import { RpcTarget, type RpcStub } from 'capnweb'
import type { AuthenticatedApi, BlueprintBindingAnnotation, BlueprintGadgetSummary, GadgetBindingInfo, BlueprintLibrarySummary, BlueprintPublicInfo, BlueprintScreenshotUpload, BlueprintUnpublishedChanges, BlueprintUserSummary, GatekeeperVendorInfo, OutputSummary, OwnBlueprintsSubscriber } from '@gadgets/workshop-shared/api'
import type { TemplateConnection } from '@/blocks/connectionNotes'
import { keepSubscribed } from '@/rpc/keepSubscribed'
import { inTemplates, staleNote, templateConnectionsOf, type TemplateAnnotations } from './templateConnections'
import { templatesOf, type Template } from './templates'

// Where a picture waits for its template's change to be sent again (`TemplateStore.retry`).
const pictureKey = (workspaceId: string, templateId: string) => `${workspaceId}/${templateId}`

/** The templates, as far as they have been read. */
export type TemplatesState =
  | { status: 'loading' }
  | {
      status: 'ready'
      templates: Template[]
      /** The ids of the starred ones, in their order. */
      stars: string[]
      /** The deployment's services, to name those of a template that is not listed (`withServices`). */
      vendors: readonly GatekeeperVendorInfo[]
    }
  | { status: 'failed'; message: string }

/** The part of the user's API the templates are read and kept through. */
export type TemplatesApi = Pick<
  RpcStub<AuthenticatedApi>,
  'listFeaturedBlueprints' | 'listLibraryBlueprints' | 'subscribeToOwnBlueprints' | 'listGatekeeperVendors' | 'setBlueprintPinned' | 'openWorkspace' | 'deleteOrphanedBlueprint' | 'importBlueprint' | 'removeBlueprintFromLibrary'
>

/** A gadget to make a template from, by where it is and what it is called. */
export type TemplateSource = Pick<OutputSummary, 'workspaceId' | 'workpieceId' | 'title'>

const LOADING: TemplatesState = { status: 'loading' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What the server calls with the user's own blueprints. A class, because the server must receive a
 * single stub for the object. The server letting go of it (`Symbol.dispose`) is said through
 * `onReleased`.
 */
class OwnBlueprintsListener extends RpcTarget implements OwnBlueprintsSubscriber {
  constructor(
    private readonly onSnapshot: (blueprints: BlueprintUserSummary[]) => void,
    private readonly onUpdated: (blueprintId: string, blueprint: BlueprintUserSummary | null) => void,
    private readonly onReleased: () => void,
  ) {
    super()
  }

  async snapshot(blueprints: BlueprintUserSummary[]) {
    this.onSnapshot(blueprints)
  }

  async updated(blueprintId: string, blueprint: BlueprintUserSummary | null) {
    this.onUpdated(blueprintId, blueprint)
  }

  [Symbol.dispose]() {
    this.onReleased()
  }
}

/**
 * The templates there are to start something from (`templatesOf`): the deployment's featured
 * blueprints, the user's saved ones and those they created, with their stars, which are the
 * backend's `pinned`. Those they created are kept live by their account
 * (`subscribeToOwnBlueprints()`), which says as each is created, edited, released or deleted, and
 * as its gadget has changes to release; the rest are read. Observable through
 * `subscribe`/`getSnapshot`, so that the store and a template's page show the same. A star is
 * shown at once and put back if the server refuses it.
 */
export class TemplateStore {
  #state: TemplatesState = LOADING
  readonly #listeners = new Set<() => void>()
  #api: TemplatesApi | undefined
  #userId: string | undefined
  #run = 0
  #read: { featured: BlueprintPublicInfo[]; library: BlueprintLibrarySummary[]; vendors: GatekeeperVendorInfo[] } | undefined
  #own: BlueprintUserSummary[] | undefined
  #stopOwn: (() => void) | undefined

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#state

  /** The owner's rows, available even if the featured or saved lists fail to load. */
  getOwnSnapshot = () => this.#own

  /**
   * Reads them through `api`, signed in as `userId`; another, as a new connection brings, reads
   * them again, with what was read shown meanwhile. Another account, as signing in again after
   * the session ended can bring, starts over instead: what the last one had is not shown to it,
   * its unlisted templates' ids least of all, which are enough to open them.
   */
  connect(api: TemplatesApi, userId: string) {
    if (api === this.#api) return
    this.#api = api
    if (userId !== this.#userId) {
      this.#userId = userId
      this.#run++
      this.#read = undefined
      this.#own = undefined
      this.#publish(LOADING)
    }
    this.#stopOwn?.()
    this.#stopOwn = keepSubscribed((released, current) =>
      api.subscribeToOwnBlueprints(new OwnBlueprintsListener(
        (blueprints) => {
          if (!current()) return
          this.#own = blueprints
          this.#derive(true)
        },
        (id, blueprint) => {
          if (!current() || !this.#own) return
          const at = this.#own.findIndex((each) => each.id === id)
          const own = [...this.#own]
          if (at === -1) {
            // A new one is the latest.
            if (blueprint) own.unshift(blueprint)
          } else if (blueprint) own[at] = blueprint
          else own.splice(at, 1)
          this.#own = own
          this.#derive(false)
        },
        released,
      )))
    void this.reload()
  }

  /**
   * Reads the featured, the saved and the services again; the user's own are live. The stars are
   * as read too, unless they are to stay as shown (`readStars` false), which may be ahead of it.
   */
  reload = async (readStars = true) => {
    const api = this.#api
    if (!api) return
    const run = ++this.#run
    try {
      const [featured, library, vendors] = await Promise.all([
        api.listFeaturedBlueprints(),
        api.listLibraryBlueprints(),
        // Without them, a template's services go by what its creator called them.
        api.listGatekeeperVendors().catch(() => []),
      ])
      if (run !== this.#run) return
      this.#read = { featured, library, vendors }
      this.#derive(readStars)
    } catch (error) {
      // What was read stays up when reading it again fails.
      if (run === this.#run && this.#state.status !== 'ready') this.#publish({ status: 'failed', message: messageOf(error) })
    }
  }

  // Once both are known. One of the user's own changing keeps the stars as they are shown, which
  // may be ahead of what was read.
  #derive(readStars: boolean) {
    if (!this.#own) return
    if (!this.#read) {
      for (const listener of this.#listeners) listener()
      return
    }
    const { templates, stars } = templatesOf({ ...this.#read, own: this.#own })
    const current = this.#state
    this.#publish({ status: 'ready', templates, stars: readStars || current.status !== 'ready' ? stars : current.stars, vendors: this.#read.vendors })
  }

  /** Stars and unstars them as `stars` says, in its order. */
  setStars = (stars: string[]) => {
    const current = this.#state
    if (current.status !== 'ready' || !this.#api) return
    const before = new Set(current.stars)
    const after = new Set(stars)
    const changed = [...new Set([...before, ...after])].filter((id) => before.has(id) !== after.has(id))
    this.#publish({ ...current, stars })
    const api = this.#api
    // Someone else's, starred from its link, is saved by that: the saved are read again to have
    // it, with the stars left as shown, as one may be taken off again before the read is back.
    const saves = changed.some((id) => after.has(id) && !current.templates.some((template) => template.id === id))
    Promise.all(changed.map((id) => api.setBlueprintPinned(id, after.has(id)))).then(() => {
      if (saves) void this.reload(false)
    }, () => {
      // Put back, rather than shown as kept.
      const now = this.#state
      if (now.status === 'ready') this.#publish({ ...now, stars: current.stars })
    })
  }

  /**
   * Creates a new template from one of the user's apps, under `title` (its own unless another is
   * given) and with what it is for and a picture of it, where they are given, from what it has
   * committed (`GadgetClient.createBlueprint()`). What it is to say of its connections (`notes`)
   * is kept first (`setBlueprintAnnotation()`), as the template is made of what is kept, and
   * nothing is made if that fails. Gives its id.
   */
  create = async (
    app: TemplateSource,
    { title, description, screenshot, notes = [] }: { title?: string; description?: string; screenshot?: BlueprintScreenshotUpload; notes?: TemplateAnnotations } = {},
  ): Promise<string> => {
    // Disposed by hand: `using` is not lowered for every browser this runs in. Pipelined, so it is one round trip.
    const overseer = this.#connected().openWorkspace(app.workspaceId)
    const gadget = overseer.getGadget(app.workpieceId)
    try {
      await this.#keepNotes(gadget, notes)
      try {
        const { id } = await gadget.createBlueprint(title?.trim() || app.title, description?.trim() || undefined, screenshot)
        return id
      } catch (error) {
        // It may have been made part-way, under an id that only the workspace knows: the one of
        // this gadget that it lists as stopped is what the picture then waits for. With none,
        // nothing was made, and the picture is the next attempt's to give.
        if (screenshot !== undefined) {
          const stopped = (await overseer.listBlueprints().catch(() => [])).filter(({ gadgetId, dirty }) => dirty && gadgetId === app.workpieceId)
          if (stopped.length === 1) this.#pictures.set(pictureKey(app.workspaceId, stopped[0].id), screenshot)
        }
        throw error
      }
    } finally {
      gadget[Symbol.dispose]()
      overseer[Symbol.dispose]()
    }
  }

  /**
   * A gadget's connections that a template made from it asks whoever uses it for
   * (`GadgetClient.listBindings()`, with no chat: only what it has kept), each with what the
   * template says of it now (`getBlueprintAnnotation()`) and its service as the deployment names it.
   */
  connections = async ({ workspaceId, workpieceId }: Pick<TemplateSource, 'workspaceId' | 'workpieceId'>): Promise<TemplateConnection[]> => {
    const api = this.#connected()
    const overseer = api.openWorkspace(workspaceId)
    const gadget = overseer.getGadget(workpieceId)
    try {
      const [bindings, vendors] = await Promise.all([
        gadget.listBindings(),
        // Without them, a connection is drawn with the first letter of its name.
        this.#read?.vendors ?? api.listGatekeeperVendors().catch(() => []),
      ])
      const carried = bindings.filter(inTemplates)
      const annotations = await Promise.all(carried.map(({ name }) => gadget.getBlueprintAnnotation(name)))
      return templateConnectionsOf(carried, annotations, vendors)
    } finally {
      gadget[Symbol.dispose]()
      overseer[Symbol.dispose]()
    }
  }

  /**
   * The templates made from a workspace's gadgets (`Overseer.listBlueprints()`), each naming the
   * gadget it is of (`gadgetId`).
   */
  createdFrom = async (workspaceId: string): Promise<BlueprintGadgetSummary[]> => {
    const overseer = this.#connected().openWorkspace(workspaceId)
    try {
      return await overseer.listBlueprints()
    } finally {
      overseer[Symbol.dispose]()
    }
  }

  /**
   * Releases what the gadget a template is of has changed since (`Overseer.updateBlueprint()`):
   * with code, as the template's next version (`updateCode`, which takes its bindings too), and
   * otherwise its bindings alone (`updateBindings`). Then reads the featured and the saved again,
   * which it may be among. The user's own hear of it from their account.
   */
  release = async (workspaceId: string, templateId: string, changes: BlueprintUnpublishedChanges): Promise<void> => {
    // A picture that waited for an earlier change is not this one's to send, should this stop too.
    this.#pictures.delete(pictureKey(workspaceId, templateId))
    const overseer = this.#connected().openWorkspace(workspaceId)
    try {
      await overseer.updateBlueprint(templateId, changes.code ? { updateCode: true } : { updateBindings: true })
    } finally {
      overseer[Symbol.dispose]()
    }
    await this.reload()
  }

  /**
   * Sends a template's last change again where it stopped part-way (`Overseer.retryBlueprintPublish()`,
   * for one the workspace lists as `dirty`): what was being released then, not what its gadget
   * has changed since. A picture that was on its way with that change is not among what the
   * workspace sends again, so it is sent after, where this still has it: the picture of the
   * template's last change that stopped, and of no other. Then reads the featured and the saved
   * again, as a release does.
   */
  retry = async (workspaceId: string, templateId: string): Promise<void> => {
    const overseer = this.#connected().openWorkspace(workspaceId)
    try {
      await overseer.retryBlueprintPublish(templateId)
      // The workspace sends the change again without its picture, which it does not keep: the
      // one that was on its way with the change is sent after it, where it is still had here.
      const key = pictureKey(workspaceId, templateId)
      if (this.#pictures.has(key)) {
        const screenshot = this.#pictures.get(key)
        this.#pictures.delete(key)
        try {
          await overseer.updateBlueprint(templateId, { screenshot })
        } catch (error) {
          throw new Error(`It was published again, but its picture could not be kept (${error instanceof Error ? error.message : String(error)}). Add the picture again from Edit details.`, { cause: error })
        }
      }
    } finally {
      overseer[Symbol.dispose]()
    }
    await this.reload()
  }

  /**
   * Changes a template's title and what it is for, and its picture where one is given, or `null`
   * to take it away (`Overseer.updateBlueprint()`), then reads the featured and the saved again,
   * as a release does. Its code and version stay as they are. Given what it is to say of its
   * gadget's connections (`notes`), that is kept first (`setBlueprintAnnotation()`), and the
   * template then takes its connections as they are now with the rest (`updateBindings`), in one
   * change.
   */
  update = async (
    workspaceId: string,
    templateId: string,
    { title, description, screenshot, notes }: { title: string; description: string; screenshot?: BlueprintScreenshotUpload | null; notes?: { workpieceId: number; annotations: TemplateAnnotations } },
  ): Promise<void> => {
    const overseer = this.#connected().openWorkspace(workspaceId)
    try {
      const noted = notes !== undefined && notes.annotations.length > 0
      if (noted) {
        const gadget = overseer.getGadget(notes.workpieceId)
        try {
          await this.#keepNotes(gadget, notes.annotations)
        } finally {
          gadget[Symbol.dispose]()
        }
      }
      // Whatever picture waited for an earlier change is not this one's.
      this.#pictures.delete(pictureKey(workspaceId, templateId))
      try {
        await overseer.updateBlueprint(templateId, { title, description, ...(screenshot !== undefined ? { screenshot } : {}), ...(noted ? { updateBindings: true } : {}) })
      } catch (error) {
        // The change may be sent again (`retry`), which the picture is no part of unless it is kept here.
        if (screenshot !== undefined) this.#pictures.set(pictureKey(workspaceId, templateId), screenshot)
        throw error
      }
    } finally {
      overseer[Symbol.dispose]()
    }
    await this.reload()
  }

  /**
   * Deletes a template made from a workspace's gadget (`Overseer.deleteBlueprint()`), for everyone
   * who could have found it, then reads the featured and the saved again, as a release does. What
   * was made from it stays.
   */
  remove = async (workspaceId: string, templateId: string): Promise<void> => {
    this.#pictures.delete(pictureKey(workspaceId, templateId))
    const overseer = this.#connected().openWorkspace(workspaceId)
    try {
      await overseer.deleteBlueprint(templateId)
    } finally {
      overseer[Symbol.dispose]()
    }
    await this.reload()
  }

  /**
   * Takes in a template from a file another Workshop saved one as (`importBlueprint()`, which
   * reads it as it comes, and refuses what is not one). It is a copy of the user's own, under a
   * new id, which is given; then the saved are read again, which it is now among.
   */
  upload = async (file: ReadableStream<Uint8Array>): Promise<string> => {
    const id = await this.#connected().importBlueprint(file)
    await this.reload()
    return id
  }

  /**
   * Deletes a template of the user's that has no workspace to be deleted from: one whose
   * workspace is gone, or one they uploaded from a file (`deleteOrphanedBlueprint()`, which takes
   * it out of their account and from everyone who could have found it). Then reads the featured
   * and the saved again, as a release does. What was made from it stays.
   */
  removeOrphan = async (templateId: string): Promise<void> => {
    await this.#connected().deleteOrphanedBlueprint(templateId)
    await this.reload()
  }

  /**
   * Takes someone else's template out of the user's library (`removeBlueprintFromLibrary()`,
   * which takes its star with it), then reads the saved again. It stays where it is for everyone
   * else, and can be starred again from its link.
   */
  unsave = async (templateId: string): Promise<void> => {
    await this.#connected().removeBlueprintFromLibrary(templateId)
    await this.reload()
  }

  // The picture of each template's last change, where that stopped part-way and had one: the
  // workspace keeps the change to send again, but not its picture. Any later change to the
  // template takes its place or does away with it, so that none is sent after a change it was no part of.
  #pictures = new Map<string, BlueprintScreenshotUpload | null>()

  // Keeps what a template is to say of its gadget's connections, each only where its name is
  // still bound to what its note was written about (`staleNote`), read just before.
  async #keepNotes(gadget: { listBindings(): PromiseLike<GadgetBindingInfo[]>; setBlueprintAnnotation(name: string, annotation: BlueprintBindingAnnotation): PromiseLike<unknown> }, notes: TemplateAnnotations) {
    if (notes.length === 0) return
    if (notes.some(([, , target]) => target !== undefined)) {
      const stale = staleNote(notes, await gadget.listBindings())
      if (stale) throw new Error(stale)
    }
    await Promise.all(notes.map(([name, annotation]) => gadget.setBlueprintAnnotation(name, annotation)))
  }

  #connected() {
    if (!this.#api) throw new Error('Not connected.')
    return this.#api
  }

  #publish(state: TemplatesState) {
    this.#state = state
    for (const listener of this.#listeners) listener()
  }
}
