import type { AdminUsageSharing, NamedUser } from '@gadgets/workshop-shared/api'

// What Insights says of gadgets and blueprints in more than one place: in its lists and in the dialogs
// a row opens.

/** Who can reach a gadget, as Insights says it. */
export const SHARING_NAMES: Record<AdminUsageSharing, string> = { private: 'Private', shared: 'Shared', link: 'Link' }

/** What each sharing means, for pointing at it. */
export const SHARING_DETAILS: Record<AdminUsageSharing, string> = {
  private: 'Only its owner can reach it',
  shared: 'Collaborators its owner added can reach it',
  link: 'Anyone with a share link to it can reach it',
}

/** Where a gadget lives, said as a workspace: "in Platform team workspace". */
export const workspaceLine = ({ workspaceTitle }: { workspaceTitle?: string }) => (workspaceTitle ? `in ${workspaceTitle}` : undefined)

/**
 * Who made a gadget, where it is someone besides its owner, as a byline says it: "made by Ana". Where
 * the makers are what a list is of (`credit`), said of every gadget, its owner's too, and of one
 * whose maker is not known.
 */
export const madeBy = ({ maker, owner }: { maker?: NamedUser; owner?: NamedUser }, credit = false) =>
  maker ? (credit || maker.id !== owner?.id ? `made by ${maker.name}` : undefined) : credit ? 'maker not recorded' : undefined

/** How "People" and "Others using" differ, as every view says it. */
export const GADGET_PEOPLE_HINTS = {
  users: 'Everyone who opened it, its owner too',
  usersBesidesOwner: 'People who opened it besides its owner',
} as const

/** Why a blueprint has no build cost, and so no saving, as every view says it. */
export const noCost = (bundled: boolean) => (bundled ? 'Built-in blueprints have no build cost, so they aren’t counted' : 'Published before usage was recorded, so its build cost isn’t known')

/** What a workspace's figures count, as the list and its dialog say it. */
export const WORKSPACE_HINTS = {
  members: 'People with access to it, its owner too: to the whole workspace or to any of its gadgets',
  spend: 'Model spend in it in this time, for every source',
  gadgets: 'Gadgets in it now; how many of them were made in this time beside',
  turns: 'Chat turns started in it in this time',
  sharing: 'Who can reach it: its owner alone, collaborators, or anyone with a link to it or to one of its gadgets',
} as const
