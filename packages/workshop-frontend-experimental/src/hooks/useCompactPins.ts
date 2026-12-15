import { useSyncExternalStore } from 'react'
import { readCompactPins, subscribeCompactPins } from '@/prefs/compactPins'

/** Whether the sidebar's pinned tiles are compact, kept current as it is switched. */
export const useCompactPins = () => useSyncExternalStore(subscribeCompactPins, readCompactPins)
