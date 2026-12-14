import type { AgentAccessChoice } from './SetUpAgentDialog'

/** What was changed of something an agent can be given: whether it is, and the name typed for it. */
export type AccessChange = { given?: boolean; name?: string }

/** Something an agent can be given, as its row stands: whether it is given, its name as typed, and why that cannot be its name. */
export type AccessRow = Omit<AgentAccessChoice, 'given'> & { given: boolean; problem?: string }

/**
 * What an agent can be given as the dialog's rows: each choice with what was changed of it laid
 * over (`changed`, by id), and, for one that is given, why its name cannot be one among the names
 * of the others given (`nameProblem`). One left out has no name to be wrong, and takes none: its
 * name is free for another.
 */
export const accessRows = (
  choices: readonly AgentAccessChoice[],
  changed: Readonly<Record<number, AccessChange>>,
  nameProblem: (name: string, taken: readonly string[]) => string | undefined,
): AccessRow[] => {
  const rows = choices.map((choice) => ({ ...choice, given: changed[choice.id]?.given ?? choice.given ?? false, name: changed[choice.id]?.name ?? choice.name }))
  const given = rows.filter((row) => row.given)
  return rows.map((row) => {
    const problem = row.given ? nameProblem(row.name.trim(), given.filter((other) => other.id !== row.id).map((other) => other.name.trim())) : undefined
    return problem === undefined ? row : { ...row, problem }
  })
}

/** What the agent is given, of its rows: each one given, by its name as typed, without the spaces around it. */
export const accessGiven = (rows: readonly AccessRow[]) => rows.filter((row) => row.given).map(({ id, name }) => ({ id, name: name.trim() }))
