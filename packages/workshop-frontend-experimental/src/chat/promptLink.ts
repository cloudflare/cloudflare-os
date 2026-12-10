import { MAX_APP_PROMPT_LENGTH } from '@/gatekeeperApps/appNavigation'

/**
 * The words a prompt link (`/?prompt=<text>`) asks for a chat to start with, written in the
 * composer for whoever followed it to change and send: trimmed, and nothing for what is not
 * words, is empty, or is longer than a gatekeeper's app may ask for (`MAX_APP_PROMPT_LENGTH`), as
 * the old Workshop took them.
 */
export const promptFromSearch = (value: unknown): string | undefined => {
  // The router reads a link's `?prompt=42` or `?prompt=true` as what it spells, which was still words.
  const prompt = typeof value === 'string' ? value.trim() : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
  return prompt && prompt.length <= MAX_APP_PROMPT_LENGTH ? prompt : undefined
}
