import { CHATS_PAUSED } from './ChatsPausedMark'

/**
 * What a workspace drawn as its icon alone is called: its title, then what waits on the user in it
 * or that it has something unread, and that its chats are not kept up to date, where each is so.
 */
export const workspaceName = ({ title, attention, unread, chatsPaused }: { title: string; attention?: string; unread?: boolean; chatsPaused?: boolean }) =>
  [title, attention ? attention.toLowerCase() : unread ? 'unread' : undefined, chatsPaused ? CHATS_PAUSED.toLowerCase() : undefined]
    .filter((part) => part !== undefined)
    .join(', ')
