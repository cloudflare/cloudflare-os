import { MAX_PINNED_CHAT_TITLE, MAX_PINNED_CHATS, MAX_PREFERENCE_LENGTH, type PinnedChat } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'

/**
 * Pins a chat to the top of the sidebar's recent chats, as the latest pinned, keeping its title to
 * draw it by should the recent chats not have it, or unpins it. Past the bound, the chat pinned
 * longest ago goes.
 */
export const setChatPinned = (preferences: UserPreferences, chat: PinnedChat, pinned: boolean) => {
  const { pinnedChats } = preferences.getSnapshot()
  if (pinnedChats.some(({ key }) => key === chat.key) === pinned || chat.key.length > MAX_PREFERENCE_LENGTH) return
  const kept = { key: chat.key, title: chat.title.slice(0, MAX_PINNED_CHAT_TITLE) }
  preferences.change(({ pinnedChats: current }) => {
    const others = current.filter(({ key }) => key !== chat.key)
    return { pinnedChats: pinned ? [kept, ...others].slice(0, MAX_PINNED_CHATS) : others }
  })
}
