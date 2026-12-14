import type { BlueprintGadgetSummary } from '@gadgets/workshop-shared/api'
import type { CreateTemplateDialogProps, MadeTemplate } from '@/blocks/CreateTemplateDialog'

/** What is listed of a template made from a gadget, as its workspace says it, or its owner's account, which does not say `dirty`. */
export type MadeSummary = Pick<BlueprintGadgetSummary, 'id' | 'title' | 'description' | 'version' | 'unpublishedChanges' | 'dirty' | 'screenshotUrl'>

/**
 * The templates made from a workspace's gadgets, as they are listed: what each has to release is
 * the backend's `unpublishedChanges`, which goes by the files and the bindings of the gadget each
 * was made from, and one whose last change stopped part-way (`dirty`) is `unfinished`.
 */
export const madeTemplatesOf = (summaries: readonly MadeSummary[]): MadeTemplate[] =>
  summaries.map(({ id, title, description, version, unpublishedChanges, dirty, screenshotUrl }) => ({
    id, title, description, version, ...(unpublishedChanges ? { changes: unpublishedChanges } : {}), ...(dirty ? { unfinished: true as const } : {}), ...(screenshotUrl ? { screenshotUrl } : {}),
  }))

/**
 * A gadget's templates as their owner's account lists them (`own`, which is live), with what only
 * the workspace says (`listed`, once it is read): which of them stopped part-way through their
 * last change (`dirty`), and one that stopped before it reached the account at all, as creating
 * one can, which is listed so that it can be finished rather than made a second time.
 */
export const withUnfinished = (own: readonly MadeSummary[], listed: readonly MadeSummary[] = []): MadeSummary[] => {
  const unfinished = new Map(listed.filter(({ dirty }) => dirty).map((each) => [each.id, each]))
  const known = new Set(own.map(({ id }) => id))
  return [
    ...own.map((each) => (unfinished.has(each.id) ? { ...each, dirty: true } : each)),
    ...[...unfinished.values()].filter(({ id }) => !known.has(id)),
  ]
}

/**
 * What a workspace last said of a gadget's templates: which asking it answered (`revision`), and
 * what they are (`summaries`), or why it could not say (`failed`), with what it said the time
 * before, where it did.
 */
export type WorkspaceTemplatesRead = { revision: number; summaries?: readonly MadeSummary[]; failed?: string }

/**
 * Where a gadget stands as a template: the templates it has, by its owner's account (`own`, for
 * the owner alone: live, and shown whatever the workspace says) and by its workspace as last read
 * (`read`). That it has none is what lets one be made, and only the workspace knows of one whose
 * making stopped before it reached the account. So none is said only once the workspace has
 * answered the last asking (`revision`): until then it is still being checked, and where that
 * asking failed it could not be, which is not leave to make one.
 */
export const madeStateOf = (own: readonly MadeSummary[] | undefined, read: WorkspaceTemplatesRead | undefined, revision: number): CreateTemplateDialogProps['existing'] => {
  const made = own ? withUnfinished(own, read?.summaries) : read?.summaries
  const answered = read?.revision === revision
  if (made && (made.length > 0 || (answered && read.failed === undefined))) return { status: 'ready', templates: madeTemplatesOf(made) }
  if (answered && read.failed !== undefined) return { status: 'failed', message: read.failed }
  return { status: 'loading' }
}
