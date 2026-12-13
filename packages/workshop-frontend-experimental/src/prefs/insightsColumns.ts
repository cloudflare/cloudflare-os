import { isRecord, stored } from './stored'

/** Which of a list's columns were turned on or off, by id; one not here shows as it does by default. */
export type ColumnChoices = Record<string, boolean>

/** A `parse` for `ColumnChoices`: only what is on or off is kept. */
export const columnChoices = (value: unknown): ColumnChoices | undefined =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')) : undefined

const people = stored('workshop-app:insights-people-columns', columnChoices, {})

/**
 * Which columns Insights' People shows, for this device. Kept as choices rather than a list, so
 * that a column added later shows as it does by default until it is chosen too.
 */
export const readPeopleColumns = people.read
export const writePeopleColumns = people.write

const gadgets = stored('workshop-app:insights-gadgets-columns', columnChoices, {})

/** Which columns Insights' Gadgets shows, for this device, kept as People's are. */
export const readGadgetsColumns = gadgets.read
export const writeGadgetsColumns = gadgets.write

const workspaces = stored('workshop-app:insights-workspaces-columns', columnChoices, {})

/** Which columns Insights' Workspaces shows, for this device, kept as People's are. */
export const readWorkspacesColumns = workspaces.read
export const writeWorkspacesColumns = workspaces.write
