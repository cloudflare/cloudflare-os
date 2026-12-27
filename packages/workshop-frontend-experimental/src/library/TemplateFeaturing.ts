/** The part of the deployment's admin capability that featuring a template uses (`AdminApi`). */
export type FeaturingAdmin = {
  isBlueprintFeatured(templateId: string): PromiseLike<boolean | null>
  setBlueprintFeatured(templateId: string, featured: boolean): PromiseLike<void>
}

export type TemplateFeaturingSnapshot = {
  /**
   * Whether the deployment features it. Absent until that is read, and for one that cannot be
   * featured (one uploaded from a file, or one the deployment ships), for which nothing is offered.
   */
  featured?: boolean
  /** A change is on its way. */
  busy: boolean
  /** Why the last change was not made. */
  problem?: string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Whether the deployment features one template, which lists it for everyone as the organization's
 * own, and changing that, for a deployment admin (`AdminApi.isBlueprintFeatured()` and
 * `setBlueprintFeatured()`, which records the change in the deployment's audit log). A change is
 * shown at once and put back if it is refused, with why; `onChanged` is told once one is made.
 * Observable through `subscribe`/`getSnapshot`; `stop()` drops what comes back afterwards.
 */
export class TemplateFeaturing {
  #snapshot: TemplateFeaturingSnapshot = { busy: false }
  readonly #listeners = new Set<() => void>()
  #stopped = false

  constructor(
    private readonly admin: FeaturingAdmin,
    private readonly templateId: string,
    private readonly onChanged?: () => void,
  ) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#snapshot

  /** Reads whether it is featured. Not knowing is offering nothing, so a failure says nothing. */
  read = async () => {
    try {
      const featured = await this.admin.isBlueprintFeatured(this.templateId)
      // A change made meanwhile is the later word.
      if (featured !== null && !this.#snapshot.busy && this.#snapshot.featured === undefined) this.#publish({ ...this.#snapshot, featured })
    } catch {
      // Left unknown.
    }
  }

  /** Features it, or stops featuring it. Nothing while another change is on its way, or before it is known whether it can be. */
  set = async (featured: boolean) => {
    const before = this.#snapshot
    if (before.busy || before.featured === undefined || before.featured === featured) return
    this.#publish({ featured, busy: true })
    try {
      await this.admin.setBlueprintFeatured(this.templateId, featured)
      this.#publish({ featured, busy: false })
      if (!this.#stopped) this.onChanged?.()
    } catch (error) {
      this.#publish({ featured: before.featured, busy: false, problem: `Couldn’t ${featured ? 'feature the blueprint' : 'stop featuring the blueprint'}: ${messageOf(error)}` })
    }
  }

  stop() {
    this.#stopped = true
  }

  #publish(snapshot: TemplateFeaturingSnapshot) {
    if (this.#stopped) return
    this.#snapshot = snapshot
    for (const listener of this.#listeners) listener()
  }
}
