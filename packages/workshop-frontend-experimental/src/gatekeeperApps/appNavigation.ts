/** The longest prompt an app may start a chat with. */
export const MAX_APP_PROMPT_LENGTH = 4_000

/** The longest path of its own an app may go to. */
export const MAX_APP_PATH_LENGTH = 4_096

// A Durable Object's id, which is what a workspace's is.
const WORKSPACE_ID = /^[0-9a-f]{64}$/

/** A workspace an app asks to go to, and the gadget in it to show beside it. */
export type AppWorkspaceTarget = { workspaceId: string; gadgetId?: number }

/**
 * A workspace an app asked to go to, checked here, as the app is not trusted: the router would
 * take whatever it was given. Throws for anything that is not a workspace's id and a gadget's.
 */
export const parseAppWorkspaceTarget = (workspaceId: unknown, gadgetId: unknown): AppWorkspaceTarget => {
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID.test(workspaceId)) throw new TypeError('Invalid gatekeeper app workspace target.')
  if (gadgetId === undefined) return { workspaceId }
  if (typeof gadgetId !== 'number' || !Number.isSafeInteger(gadgetId) || gadgetId < 0) throw new TypeError('Invalid gatekeeper app workspace target.')
  return { workspaceId, gadgetId }
}

/** A prompt an app asked to start a chat with, trimmed; throws for one that is empty or too long. */
export const normalizeAppPrompt = (value: unknown): string => {
  if (typeof value !== 'string') throw new TypeError('Gatekeeper app prompt must be text.')
  const prompt = value.trim()
  if (!prompt) throw new TypeError('Gatekeeper app prompt cannot be empty.')
  if (prompt.length > MAX_APP_PROMPT_LENGTH) throw new RangeError('Gatekeeper app prompt is too long.')
  return prompt
}

/**
 * A path of its own an app asked to go to (see `@gadgets/workshop-shared/gatekeeper-app`), checked
 * here, as the app is not trusted: `/`, or `/` and segments that are not empty, `.` or `..`, with
 * no control characters. It is put under the app's own address, so nothing else is checked.
 * Throws for anything else.
 */
export const parseAppPath = (value: unknown): string => {
  if (typeof value !== 'string' || !value.startsWith('/')) throw new TypeError('Invalid gatekeeper app path.')
  if (value.length > MAX_APP_PATH_LENGTH) throw new RangeError('Gatekeeper app path is too long.')
  if (value === '/') return value
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is refused.
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new TypeError('Invalid gatekeeper app path.')
  if (value.slice(1).split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) throw new TypeError('Invalid gatekeeper app path.')
  return value
}
