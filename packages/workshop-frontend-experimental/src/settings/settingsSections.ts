import { AppWindowIcon, ChartUpIcon, ChipIcon, FilterHorizontalIcon, Notification01Icon, UserIcon, type Icon } from '@/components/icons'

/** The parts of the settings, by what each is called in the page's address (`?section=`). */
export const SETTINGS_SECTION_IDS = [
  'profile',
  'preferences',
  'notifications',
  'models',
  'usage',
] as const

export type SettingsSection = (typeof SETTINGS_SECTION_IDS)[number]

export const isSettingsSection = (value: unknown): value is SettingsSection =>
  SETTINGS_SECTION_IDS.includes(value as SettingsSection)

/** The part shown where none is named and there is room for one beside the list of them. */
export const FIRST_SECTION: SettingsSection = 'profile'

type SectionInfo = {
  id: SettingsSection
  label: string
  /** What is in it, in a few words: under its name in the list, and under its heading. */
  summary: string
  icon: Icon
}

/** Parts listed together, under what they have in common where it is said. */
type SectionGroup = { label?: string; sections: SectionInfo[] }

/**
 * The user's own parts, in the order they are listed: one list, with no heading over it, as there
 * are few enough to read at a glance.
 */
export const SETTINGS_GROUP: SectionGroup = {
  sections: [
    { id: 'profile', label: 'Profile', summary: 'Name, picture, identity and password', icon: UserIcon },
    { id: 'preferences', label: 'Preferences', summary: 'Appearance, side pane and developer mode', icon: FilterHorizontalIcon },
    { id: 'notifications', label: 'Notifications', summary: 'This browser and muted workspaces', icon: Notification01Icon },
    { id: 'models', label: 'Models', summary: 'Default and quick models, and your own', icon: ChipIcon },
    { id: 'usage', label: 'Usage & billing', summary: 'Free requests and billing', icon: ChartUpIcon },
  ],
}

/**
 * A page of its own that a tool the user has turned on brings (`listGatekeeperApps()`), listed
 * among the settings after the user's own parts, with its address where there is one.
 */
export type SettingsApp = { id: string; title: string; iconUrl?: string; href?: string }

/** How the ways to the settings name a tool's app among the parts, which none of theirs can be. */
export const appNavId = (appId: string) => `app:${appId}`

/** The tool's app a way to the settings names (`appNavId`), or undefined for one of the parts. */
export const appOfNavId = (id: string) => (id.startsWith('app:') ? id.slice('app:'.length) : undefined)

/**
 * The parts as the ways to them list them (`SettingsSidebar`, `SettingsMenu`), each with its
 * address where `href` gives one, and the tools' apps after the user's own parts, in their list.
 * The deployment's own settings are not among them: they are its admin area (`adminSections`).
 */
export const settingsNavGroups = (href?: (section: SettingsSection) => string, apps: SettingsApp[] = []) => {
  const items = SETTINGS_GROUP.sections.map((section) => ({ ...section, href: href?.(section.id) }))
  const appItems = apps.map(({ id, title, iconUrl, href: appHref }) => ({ id: appNavId(id), label: title, icon: AppWindowIcon, iconUrl, href: appHref }))
  return [{ label: SETTINGS_GROUP.label, items: [...items, ...appItems] }]
}

export const sectionInfo = (id: SettingsSection): SectionInfo =>
  SETTINGS_GROUP.sections.find((section) => section.id === id)!
