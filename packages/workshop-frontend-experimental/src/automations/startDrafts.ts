/**
 * What a way to add an automation or an agent writes in a new chat's composer, for the user to
 * finish before it is sent: the agent sets it up from what they say.
 */
export const AUTOMATION_DRAFT = 'Set up an automation that '
export const AGENT_DRAFT = 'Set up an agent that '

/** Things to ask for in a chat that would make an automation, for the empty state. */
export const AUTOMATION_EXAMPLES = [
  { prompt: 'Every weekday at 9 AM, summarize what came into my inbox overnight' },
  { prompt: 'When a new issue is opened in our GitHub repo, label it and suggest who should take it' },
  { prompt: 'Every Friday afternoon, write up what changed in our sales sheet this week' },
]
