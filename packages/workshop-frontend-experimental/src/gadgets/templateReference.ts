// A template's page in this app, and the address it is shared by, which the old app's page had too.
const TEMPLATE_PATHS = [/^\/library\/templates\/([^/]+)\/?$/, /^\/blueprint\/([^/]+)\/?$/]

// Published ids are random hex and the deployment's own are names such as `format.document`. A
// leading dot is refused, as the keys the templates' store keeps for itself start with one.
const BARE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * The id of the template that pasted text names: the id itself, or a link to the template's page
 * (`/library/templates/<id>`, or `/blueprint/<id>` as it is shared), with whatever a pasted link
 * picks up around it. Null for anything else.
 *
 * A link's origin is not compared with this deployment's, which answers to more than one. A link
 * to another deployment names a template this one does not have, and looking it up says so.
 */
export const parseTemplateReference = (text: string): string | null => {
  const trimmed = text.trim()
  if (BARE_ID.test(trimmed)) return trimmed
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const encoded = TEMPLATE_PATHS.map((path) => path.exec(url.pathname)?.[1]).find((id) => id !== undefined)
  if (encoded === undefined) return null
  try {
    const id = decodeURIComponent(encoded)
    return BARE_ID.test(id) ? id : null
  } catch {
    return null
  }
}

/**
 * How far looking up what was typed has got: nothing typed, not a link or an ID, being read,
 * no such template, could not be read, or the template it names.
 */
export type TemplateLookup<Template> =
  | { status: 'empty' | 'invalid' | 'loading' | 'notFound' | 'failed' }
  | { status: 'found'; id: string; template: Template }

export type TemplateReferenceSnapshot<Template> = { text: string; lookup: TemplateLookup<Template> }

/**
 * A template named by its link or ID, as it is typed: each change is looked up (`read`, which
 * resolves null for no such template), and only the answer for what is typed now is kept, so that
 * a slow answer for what was typed before does not replace it. Observable through
 * `subscribe`/`getSnapshot`.
 */
export class TemplateReference<Template> {
  #snapshot: TemplateReferenceSnapshot<Template> = { text: '', lookup: { status: 'empty' } }
  #listeners = new Set<() => void>()
  // Bumped by every change, so an answer can tell it is for what was typed before.
  #asked = 0

  constructor(private readonly read: (id: string) => Promise<Template | null>) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  getSnapshot = () => this.#snapshot

  /** What is typed now, looked up where it names a template. */
  set = (text: string) => {
    const asked = ++this.#asked
    const id = parseTemplateReference(text)
    if (id === null) {
      this.#publish({ text, lookup: { status: text.trim() === '' ? 'empty' : 'invalid' } })
      return
    }
    this.#publish({ text, lookup: { status: 'loading' } })
    // A reader that throws, as with no connection to read over, could not read it.
    Promise.resolve().then(() => this.read(id)).then(
      (template) => {
        if (asked === this.#asked) this.#publish({ text, lookup: template === null ? { status: 'notFound' } : { status: 'found', id, template } })
      },
      () => {
        if (asked === this.#asked) this.#publish({ text, lookup: { status: 'failed' } })
      },
    )
  }

  #publish(snapshot: TemplateReferenceSnapshot<Template>) {
    this.#snapshot = snapshot
    for (const listener of this.#listeners) listener()
  }
}
