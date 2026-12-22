import { useReducer } from 'react'
import {
  AiMagicIcon, AppWindowIcon, Brain03Icon, CodeIcon, ComputerIcon, Folder02Icon, GridViewIcon,
  LibrariesIcon, Moon02Icon, PaintBoardIcon, PanelLeftIcon, Sun03Icon,
} from '@/components/icons'
import { AgentIcon } from '@/components/AgentIcon'
import { useAgentsProto } from '@/hooks/useAgentsProto'
import { useDevMode } from '@/hooks/useDevMode'
import { useGadgetsIa } from '@/hooks/useGadgetsIa'
import { useThinkingDisplay } from '@/hooks/useThinkingDisplay'
import { type MotionLevel, useMotionLevel } from '@gadgets/ui'
import { readTheme, writeTheme, type Theme } from '@/prefs/appearance'
import { writeDevMode } from '@/prefs/devMode'
import type { StartGadgetsLayout } from '@/prefs/gadgetsIa'
import { readLayoutPrefs, writeLayoutPrefs } from '@/prefs/layoutPrefs'
import { writeMotionLevel } from '@/prefs/motion'
import type { ThinkingDisplay } from '@/prefs/thinkingDisplay'
import { MOTION_OPTIONS, START_GADGETS_LAYOUT_OPTIONS, THEME_OPTIONS, THINKING_OPTIONS } from './preferenceOptions'
import type { ChoiceSetting, ToggleSetting } from './settingDefinition'

/** The Preferences settings that are kept on this device, each in force as it is set. */
export const usePreferenceSettings = () => {
  // The layout is read as it stands, so it is read again once changed here.
  const [, changed] = useReducer((count: number) => count + 1, 0)
  const motion = useMotionLevel()
  const devMode = useDevMode()
  const [thinkingDisplay, writeThinkingDisplay] = useThinkingDisplay()
  const gadgetsIa = useGadgetsIa()
  const agentsProto = useAgentsProto()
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
    description: 'Follows your system unless you choose, and starts calmer on a touch device. Saved in this browser.',
    keywords: ['motion', 'reduce', 'reduced', 'transitions'],
    icon: AiMagicIcon,
    value: motion,
    options: MOTION_OPTIONS,
    placeholder: 'Full',
    set: writeMotionLevel,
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
  const startGadgetsLayout: ChoiceSetting<StartGadgetsLayout> = {
    kind: 'choice',
    section: 'preferences',
    title: 'Home below composer',
    description: 'Try segmented Apps & Workspaces tabs or a two-shelf OS App Launcher under the start page composer. Saved in this browser.',
    keywords: ['prototype', 'gadgets', 'apps', 'launcher', 'tabs', 'home', 'shortcuts', 'ia'],
    icon: GridViewIcon,
    value: gadgetsIa.startLayout,
    options: START_GADGETS_LAYOUT_OPTIONS,
    placeholder: 'Default',
    set: gadgetsIa.setStartLayout,
  }
  const sidebarAppsDock: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Sidebar apps dock',
    description: 'Show a dedicated Apps dock at the top of the sidebar, separating gadgets you use from recent chats. Saved in this browser.',
    keywords: ['prototype', 'gadgets', 'apps', 'dock', 'sidebar', 'ia'],
    icon: AppWindowIcon,
    checked: gadgetsIa.sidebarAppsDock,
    set: gadgetsIa.setSidebarAppsDock,
  }
  const sidebarPromoteApps: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Promote Apps in sidebar',
    description: 'Rename Library to Apps and move Apps and Workspaces to the top of the sidebar above chats. Saved in this browser.',
    keywords: ['prototype', 'gadgets', 'apps', 'library', 'sidebar', 'promote', 'ia'],
    icon: LibrariesIcon,
    checked: gadgetsIa.sidebarPromoteApps,
    set: gadgetsIa.setSidebarPromoteApps,
  }
  const sidebarWorkspaceFolders: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Workspace folders in sidebar',
    description: 'Group the sidebar into collapsible workspace folders showing each workspace’s apps and chats separately. Saved in this browser.',
    keywords: ['prototype', 'folders', 'workspaces', 'gadgets', 'apps', 'sidebar', 'ia'],
    icon: Folder02Icon,
    checked: gadgetsIa.sidebarWorkspaceFolders,
    set: gadgetsIa.setSidebarWorkspaceFolders,
  }
  const agentsActivityPill: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Sidebar live agents pill',
    description: 'Show a live background agents pill and control-center popover in the sidebar. Saved in this browser.',
    keywords: ['prototype', 'agents', 'running', 'pill', 'sidebar', 'activity'],
    icon: AgentIcon,
    checked: agentsProto.activityPill,
    set: agentsProto.setActivityPill,
  }
  const agentsGadgetHeaderPill: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Gadget header runs pill',
    description: 'Show a live runs pill beside Chat in an open gadget’s header so you can see agents it spawned. Saved in this browser.',
    keywords: ['prototype', 'agents', 'running', 'gadget', 'header', 'pill'],
    icon: AgentIcon,
    checked: agentsProto.gadgetHeaderPill,
    set: agentsProto.setGadgetHeaderPill,
  }
  const agentsHomeStrip: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Home “Running now” strip',
    description: 'Show a live strip of active background agents on the start page whenever agents are working. Saved in this browser.',
    keywords: ['prototype', 'agents', 'running', 'home', 'strip'],
    icon: AgentIcon,
    checked: agentsProto.homeStrip,
    set: agentsProto.setHomeStrip,
  }
  const agentsInlineAppBadges: ToggleSetting = {
    kind: 'toggle',
    section: 'preferences',
    title: 'Inline app run badges',
    description: 'Show live agent badges and active runs directly under apps inside workspace folders. Saved in this browser.',
    keywords: ['prototype', 'agents', 'running', 'apps', 'folders', 'badges'],
    icon: AgentIcon,
    checked: agentsProto.inlineAppBadges,
    set: agentsProto.setInlineAppBadges,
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
  return {
    theme: themeSetting,
    motion: motionSetting,
    autoOpenOutputs,
    thinking,
    startGadgetsLayout,
    sidebarAppsDock,
    sidebarPromoteApps,
    sidebarWorkspaceFolders,
    agentsActivityPill,
    agentsGadgetHeaderPill,
    agentsHomeStrip,
    agentsInlineAppBadges,
    developerMode,
  }
}
