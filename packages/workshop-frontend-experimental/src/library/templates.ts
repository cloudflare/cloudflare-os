import {
  blueprintScreenshotUrl,
  type BlueprintLibrarySummary,
  type BlueprintOutput,
  type BlueprintPublicInfo,
  type BlueprintSource,
  type BlueprintUserSummary,
  type GatekeeperVendorInfo,
} from '@gadgets/workshop-shared/api'
import { APP } from './libraryList'
import { setupNeedsOf } from './templateSetup'

/** A service a template's binding is to, as the deployment names it (`GatekeeperVendorInfo`). */
export type TemplateService = { name: string; logoUrl?: string; color?: string }

/**
 * Something to start from that somebody created: what the backend calls a blueprint, as the
 * library says it; whether it is the organization's own (one the deployment features) rather than
 * one of its people's; whether it is the user's own, created by them; and the services its
 * bindings are to, by the binding, where the deployment has them.
 */
export type Template = BlueprintPublicInfo & {
  organization?: true
  mine?: true
  /** Where one of the user's own was made from, which is where it is released to and deleted from. */
  source?: BlueprintSource
  /** The user uploaded it from a file (`importBlueprint()`), so it is theirs to delete, though no workspace of theirs made it. */
  uploaded?: true
  /** Someone else's, kept in the user's library by reference, as starring it does: theirs to take out again (`removeBlueprintFromLibrary()`). */
  saved?: true
  services?: Record<string, TemplateService>
}

/**
 * What the viewer has of a template that is theirs to change, or nothing where it is not: the
 * workspace it was made in, while that is there, which edits, releases and deletes it; else only
 * their account, which can delete it and nothing more, as one whose workspace is gone
 * (`orphaned`) and one they uploaded from a file (`uploaded`).
 */
export type TemplateHold = { kind: 'workspace'; workspaceId: string } | { kind: 'orphaned' } | { kind: 'uploaded' }

export const templateHold = ({ mine, source, uploaded }: Template): TemplateHold | undefined => {
  if (mine && source?.type === 'workspace') return { kind: 'workspace', workspaceId: source.workspaceId }
  if (mine && source?.type === 'deletedWorkspace') return { kind: 'orphaned' }
  return uploaded ? { kind: 'uploaded' } : undefined
}

/** A service a template has to be connected to before it can be used. */
export type TemplateNeed = {
  /** Which of the template's it is. */
  key: string
  /** The service: "Jira", or what its creator called it where the deployment does not have it. */
  name: string
  /** What the template does with it, where its creator said. */
  description: string
  logoUrl?: string
  /** The service's id, as the deployment's vendors have it (`GATEKEEPER_<NAME>`, lowercased). */
  vendorId: string
  /** The kind of resource it is given (`SupportedResource.urlPattern`). */
  urlPattern: string
  /** The one its creator had, to start the service's form with. */
  resourceUrl?: string
}

/** Who a template is by, as it is said where one is listed: its creator, or the organization. */
export const templateCreator = ({ metadata, organization }: Template): { name: string; organization: boolean } =>
  organization ? { name: 'Your organization', organization: true } : { name: metadata.author.name, organization: false }

/** What making one from a template gives: what its creator says, or an app. */
export const templateType = ({ metadata }: Template): BlueprintOutput => metadata.output ?? APP

/**
 * The services a template has to be connected to before it can be used: those setup asks for
 * (`setupNeedsOf`), what only an agent it starts is given among them, but not the models it runs on.
 */
export const templateNeeds = ({ metadata, services = {} }: Template): TemplateNeed[] =>
  setupNeedsOf(metadata).flatMap((need) => {
    if (need.type !== 'connection') return []
    const { key, title, description, vendorId, urlPattern, resourceUrl } = need
    const service = services[key]
    return [{
      key,
      name: service?.name ?? title,
      // Its creator's name for what it is given says what it is for, once the service is named instead.
      description: service ? description || title : description,
      logoUrl: service?.logoUrl,
      vendorId,
      urlPattern,
      resourceUrl,
    }]
  })

/** The services a template needs, each once, however many of its bindings are to it, as where it is listed they are shown. */
export const templateServices = (template: Template): TemplateNeed[] => [...new Map(templateNeeds(template).map((need) => [need.name, need])).values()]

/** The types the templates make, each once, in the order they are first met. */
export const templateTypes = (templates: Template[]): BlueprintOutput[] => {
  const types = new Map<string, BlueprintOutput>()
  for (const type of templates.map(templateType)) {
    if (!types.has(type.id)) types.set(type.id, type)
  }
  return [...types.values()]
}

/** What a search looks through for a template: its title, what it is for, what it makes, who created it and what it needs. */
export const templateSearchText = (template: Template) => {
  const { noun, plural } = templateType(template)
  const { title, description, author } = template.metadata
  return [title, description, noun, plural, author.name, ...templateNeeds(template).map(({ name }) => name)].join(' ')
}

/**
 * A template with the services its bindings are to named as the deployment has them, logo and all
 * (`Template.services`), where it has them: one that is not listed, as one whose link was shared,
 * is named so too, or its services would be letters in place of their logos.
 */
export const withServices = <T extends Template>(template: T, vendors: readonly GatekeeperVendorInfo[]): T => {
  const named = new Map(vendors.map(({ id, description }) => [id, { name: description.displayName, logoUrl: description.logo?.url, color: description.color }]))
  const services = Object.fromEntries(Object.entries(template.metadata.bindings).flatMap(([key, binding]) => {
    const service = binding.type === 'gatekeeper' ? named.get(binding.gatekeeperName.toLowerCase()) : undefined
    return service ? [[key, service]] : []
  }))
  return Object.keys(services).length > 0 ? { ...template, services } : template
}

/** What the templates are read from: the deployment's featured blueprints, those the user saved or uploaded, and those they created, each whole. */
export type TemplateSources = {
  featured: readonly BlueprintPublicInfo[]
  library: readonly BlueprintLibrarySummary[]
  own: readonly BlueprintUserSummary[]
  /** The deployment's services, to name what a template's bindings are to. */
  vendors: readonly GatekeeperVendorInfo[]
}

/**
 * Every template the user can find, once each however many ways they have it: those the deployment
 * features, which are the organization's, then those they saved or uploaded, then those they
 * created, which are theirs. With the ids of the starred ones (the backend's `pinned`), in the
 * order they are listed.
 */
export const templatesOf = ({ featured, library, own, vendors }: TemplateSources): { templates: Template[]; stars: string[] } => {
  const byId = new Map<string, Template>()
  const stars = new Set<string>()
  const put = (info: BlueprintPublicInfo, extra: Partial<Template>) => byId.set(info.id, { ...(byId.get(info.id) ?? info), ...extra })
  for (const info of featured) put(info, { organization: true })
  for (const { id, metadata, pinned, uploaded } of library) {
    put({ id, metadata, screenshotUrl: blueprintScreenshotUrl(id, metadata) }, uploaded ? { uploaded: true } : { saved: true })
    if (pinned) stars.add(id)
  }
  for (const { id, metadata, screenshotUrl, source, pinned } of own) {
    if (pinned) stars.add(id)
    // One the user added rather than created is in their library, and listed from there.
    if (source.type !== 'imported') put({ id, metadata, screenshotUrl }, { mine: true, source })
  }
  const templates = [...byId.values()].map((template) => withServices(template, vendors))
  return { templates, stars: templates.flatMap(({ id }) => (stars.has(id) ? [id] : [])) }
}
