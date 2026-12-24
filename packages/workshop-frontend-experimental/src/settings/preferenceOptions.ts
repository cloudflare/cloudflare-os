import type { Theme } from '@/prefs/appearance'
import type { StartGadgetsLayout } from '@/prefs/gadgetsIa'
import type { ThinkingDisplay } from '@/prefs/thinkingDisplay'
import type { MotionLevel } from '@gadgets/ui'

/** What the theme can be set to, as the settings and search both name it. */
export const THEME_OPTIONS: { id: Theme; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
]

/** How thinking can be shown in a chat, as the settings, search and the composer's model menu name it. */
export const THINKING_OPTIONS: { id: ThinkingDisplay; label: string }[] = [
  { id: 'hidden', label: 'Hidden' },
  { id: 'collapsed', label: 'Collapsed' },
  { id: 'expanded', label: 'Expanded' },
]

/** What the animations can be set to, as the settings and search both name it. */
export const MOTION_OPTIONS: { id: MotionLevel; label: string }[] = [
  { id: 'full', label: 'Full' },
  { id: 'calm', label: 'Calm' },
  { id: 'off', label: 'Off' },
]

/** Prototype layouts below the start page composer. */
export const START_GADGETS_LAYOUT_OPTIONS: { id: StartGadgetsLayout; label: string }[] = [
  { id: 'default', label: 'Default' },
  { id: 'tabs', label: 'Apps & Workspaces tabs' },
  { id: 'launcher', label: 'OS App Launcher' },
]
