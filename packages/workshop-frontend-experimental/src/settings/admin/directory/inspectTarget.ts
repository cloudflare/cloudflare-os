/** An account or a workspace an admin looks into: a user by canonical id, or a workspace by id. */
export type InspectTarget = { user: string } | { workspace: string }

/** What a target is known by among the reasons given for looking: its kind and its id. */
export const targetKey = (target: InspectTarget) => ('user' in target ? `user:${target.user}` : `workspace:${target.workspace}`)
