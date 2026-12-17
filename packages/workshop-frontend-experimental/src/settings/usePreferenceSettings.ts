import { useReducer } from 'react'
import {
  AiMagicIcon, Brain03Icon, CodeIcon, ComputerIcon, Moon02Icon, PaintBoardIcon, PanelLeftIcon, PinIcon, Sun03Icon,
} from '@/components/icons'
import { useCompactPins } from '@/hooks/useCompactPins'
import { useDevMode } from '@/hooks/useDevMode'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import { type MotionLevel, useMotionLevel } from '@gadgets/ui'
import { readTheme, writeTheme, type Theme } from '@/prefs/appearance'
import { writeCompactPins } from '@/prefs/compactPins'
import { writeDevMode } from '@/prefs/devMode'
import { readLayoutPrefs, writeLayoutPrefs } from '@/prefs/layoutPrefs'
import { writeMotionLevel } from '@/prefs/motion'
import type { ThinkingDisplay } from '@/prefs/thinkingDisplay'
import { MOTION_OPTIONS, THEME_OPTIONS, THINKING_OPTIONS } from './preferenceOptions'
import type { ChoiceSetting, ToggleSetting } from './settingDefinition'

/** The Preferences settings that are kept on this device, each in force as it is set. */
export const usePreferenceSettings = () => {
  // The layout is read as it stands, so it is read again once changed here.
  const [, changed] = useReducer((count: number) => count + 1, 0)
  const motion = useMotionLevel()
  const devMode = useDevMode()
  const compact = useCompactPins()
  const [thinkingDisplay, writeThinkingDisplay] = useThinkingDisplay()
  const theme = readTheme()
  const opensNewOutputs = readLayoutPrefs().opensNewOutputs !== false

  const themeSetting: ChoiceSetting<Theme> = {
    kind: 'choice',
    section: 'preferences',
    title: 'Theme',
    description: 'Follows your system unless you choose. Saved in this browser.',
    keywords: ['appearance', 'color', 'colour', 'mode'],
    icon: PaintBoardIcon,
    value: theme,
    options: THEME_OPTIONS,
    optionIcons: { system: ComputerIcon, light: Sun03Icon, dark: Moon02Icon },
    placeholder: 'System',
    set: (next) => {
      writeTheme(next)
      changed()
    },
  }
  const motionSetting: ChoiceSetting<MotionLevel> = {
    kind: 'choice',
    section: 'preferences',
    title: 'Animations',
    description: 'Follows your system unless you choose. Saved in this browser.',
    keywords: ['motion', 'reduce', 'reduced', 'transitions'],
    icon: AiMagicIcon,
    value: motion,
    options: MOTION_OPTIONS,
    placeholder: 'Full',
    set: writeMotionLevel,
  }
  const compactPins: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Compact pins',
    description: 'Show what’s pinned to the sidebar as icons only, with each name shown when you point at it. Saved in this browser.',
    keywords: ['pinned', 'sidebar', 'icons', 'tiles', 'names', 'small', 'dense'],
    icon: PinIcon,
    checked: compact,
    set: writeCompactPins,
  }
  const autoOpenOutputs: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Auto-open outputs',
    description: 'Open gadgets and other outputs in the side pane as soon as the assistant creates them. Saved in this browser.',
    keywords: ['side pane', 'gadgets', 'apps', 'documents', 'open'],
    icon: PanelLeftIcon,
    checked: opensNewOutputs,
    set: (next) => {
      writeLayoutPrefs({ opensNewOutputs: next })
      changed()
    },
  }
  // How a chat's thinking is shown (`prefs/thinkingDisplay`), as the composer's model menu sets it too.
  // Opening or closing it in a chat is that chat's alone, and changes nothing here.
  const thinking: ChoiceSetting<ThinkingDisplay> = {
    kind: 'choice',
    section: 'preferences',
    title: 'Thinking',
    description: 'The steps the assistant takes while it works, and above each reply: hidden until you open them, each one collapsed to a line, or each one expanded. Saved in this browser.',
    keywords: ['reasoning', 'steps', 'work', 'tools', 'history', 'trace', 'show', 'always'],
    icon: Brain03Icon,
    value: thinkingDisplay,
    options: THINKING_OPTIONS,
    placeholder: 'Collapsed',
    set: writeThinkingDisplay,
  }
  const developerMode: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Developer mode',
    description: 'Show the model, context size and cost under the composer, what each workspace and chat has cost, and technical details of messages.',
    keywords: ['developer', 'debug', 'cost', 'tokens', 'context', 'model', 'thinking', 'technical'],
    icon: CodeIcon,
    checked: devMode,
    set: writeDevMode,
  }
  return { theme: themeSetting, motion: motionSetting, compactPins, autoOpenOutputs, thinking, developerMode }
}
