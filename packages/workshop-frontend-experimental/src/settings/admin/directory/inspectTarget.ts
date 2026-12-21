/** An account or a workspace an admin looks into: a user by canonical id, or a workspace by id. */
export type InspectTarget = { user: string } | { workspace: string }

/**
 * The feedback report an account or a workspace was opened from: its id, and the grant its
 * reporter gave with it, which may be for all their workspaces and is then listed by none.
 */
export type InspectionReport = { id: string; grant?: { scope: 'workspace' | 'account'; expiresAt: Date; endedAt?: Date } }

/** What a target is known by among the reasons given for looking: its kind and its id. */
export const targetKey = (target: InspectTarget) => ('user' in target ? `user:${target.user}` : `workspace:${target.workspace}`)
