import { useSyncExternalStore } from 'react'
import { readThinkingDisplay, subscribeThinkingDisplay, writeThinkingDisplay } from '@/prefs/thinkingDisplay'

/** How a chat shows what the agent is doing (`ThinkingDisplay`), and the way to change that. */
export const useThinkingDisplay = () => [
  useSyncExternalStore(subscribeThinkingDisplay, readThinkingDisplay),
  writeThinkingDisplay,
] as const
