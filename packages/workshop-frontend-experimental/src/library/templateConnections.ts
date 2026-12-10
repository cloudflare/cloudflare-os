import type { BlueprintBindingAnnotation, GadgetBindingInfo, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import type { ConnectionNote, TemplateConnection } from '@/blocks/connectionNotes'

// What a binding reaches, as a template's connection is drawn, for the kinds a template carries.
const KINDS = { gatekeeper: 'service', aiModel: 'model', agentSpawner: 'agent' } as const

type Carried = GadgetBindingInfo & { kind: keyof typeof KINDS }

/**
 * Whether a template made from a gadget carries one of its bindings, as the backend's
 * `collectBindingMetadata()` decides: not what every gadget is given by itself (`ambient`), nor
 * the deployment's admin connection, which is its owner's to add, nor one whose connection is
 * gone, nor one still waiting in a chat, which a template takes nothing of.
 */
export const inTemplates = (binding: GadgetBindingInfo): binding is Carried =>
  binding.chatId === undefined && binding.kind !== undefined && binding.kind in KINDS

/**
 * A gadget's bindings that a template carries, as its dialog lists them: what each reaches, the
 * service it is of as the deployment names it, and what the template says of it now, which is
 * `annotations`' for the same place in the list (`getBlueprintAnnotation()`), or, where nothing
 * has been said yet, what the backend would say: named after what it reaches, with no note and
 * nothing suggested.
 */
export const templateConnectionsOf = (
  bindings: readonly Carried[],
  annotations: readonly (BlueprintBindingAnnotation | null)[],
  vendors: readonly GatekeeperVendorInfo[],
): TemplateConnection[] => {
  const named = new Map(vendors.map(({ id, description }) => [id, { name: description.displayName, logoUrl: description.logo?.url, color: description.color }]))
  return bindings.map(({ name, kind, resourceTitle, vendorId, target }, at) => {
    const annotation = annotations[at]
    const service = kind === 'gatekeeper' && vendorId !== undefined ? named.get(vendorId.toLowerCase()) : undefined
    return {
      name,
      kind: KINDS[kind],
      resource: resourceTitle,
      target,
      ...(service ? { service } : {}),
      note: { title: annotation?.title || resourceTitle || name, description: annotation?.description ?? '', suggest: annotation?.suggestValue ?? false },
    }
  })
}

/**
 * What a template is to say of some of its gadget's connections, each by the name its code knows
 * it by, as `setBlueprintAnnotation()` takes it, and the connection it was written about
 * (`target`), where that is known: the name is what the note is kept under, and may be bound to
 * something else by the time it is.
 */
export type TemplateAnnotations = readonly (readonly [name: string, annotation: BlueprintBindingAnnotation, target?: number])[]

/**
 * Why notes cannot be kept as they were written, or nothing where they can: one of them names a
 * connection that is bound to something else now (`bindings`, as the gadget has them kept) than
 * what its writer saw. Kept all the same, a note that suggests its resource would offer whoever
 * uses the template something its writer never chose to.
 */
export const staleNote = (notes: TemplateAnnotations, bindings: readonly Pick<GadgetBindingInfo, 'name' | 'target' | 'chatId'>[]): string | undefined => {
  for (const [name, , target] of notes) {
    if (target === undefined) continue
    const now = bindings.find((binding) => binding.name === name && binding.chatId === undefined)
    if (now?.target !== target) return `“${name}” is connected to something else than when this was opened. Close this and open it again to see what it is connected to now.`
  }
  return undefined
}

/**
 * Notes as they are kept (`changedNotes`). A name left empty is kept so, which the backend makes
 * the name of what the connection reaches.
 */
export const annotationsOf = (notes: Readonly<Record<string, ConnectionNote>> = {}): TemplateAnnotations =>
  Object.entries(notes).map(([name, { title, description, suggest, target }]) => [name, { title, description, suggestValue: suggest }, target] as const)
