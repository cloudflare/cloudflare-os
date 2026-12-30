import {
  AppWindowIcon, Brain03Icon, Bug01Icon, ChartUpIcon, ChipIcon, ConnectIcon, FileTextIcon, FilterHorizontalIcon, Folder02Icon, Notification01Icon,
  RefreshCwIcon, SearchList01Icon, Settings02Icon, UserAdd01Icon, UserIcon, type Icon,
} from '@/components/icons'

/** The parts of the settings, by what each is called in the page's address (`?section=`). */
export const SETTINGS_SECTION_IDS = [
  'profile',
  'preferences',
  'notifications',
  'models',
  'usage',
  'admin-general',
  'admin-services',
  'admin-formats',
  'admin-models',
  'admin-access',
  'admin-workspaces',
  'admin-audit',
  'admin-reports',
  'admin-updates',
] as const

export type SettingsSection = (typeof SETTINGS_SECTION_IDS)[number]

export const isSettingsSection = (value: unknown): value is SettingsSection =>
  SETTINGS_SECTION_IDS.includes(value as SettingsSection)

/** Whether a part is one of the deployment's, which only its admins are shown (`ADMIN_GROUP`). */
export const isAdminSection = (id: SettingsSection) => id.startsWith('admin-')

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
 * The deployment's own settings, for everyone on it, which only its admins are shown, after the
 * user's own. Main's Admin page, a tab to a part.
 */
export const ADMIN_GROUP: SectionGroup = {
  label: 'Admin',
  sections: [
    { id: 'admin-general', label: 'General', summary: 'Name, logo, notices and agent instructions', icon: Settings02Icon },
    { id: 'admin-services', label: 'Services', summary: 'Which services and resources are offered', icon: ConnectIcon },
    { id: 'admin-formats', label: 'Formats', summary: 'The kinds of thing offered to be made', icon: FileTextIcon },
    { id: 'admin-models', label: 'Gateway models', summary: 'Models and providers through AI Gateway', icon: Brain03Icon },
    { id: 'admin-access', label: 'Access', summary: 'Sign-ups, finding people and view-only sharing', icon: UserAdd01Icon },
    { id: 'admin-workspaces', label: 'Workspaces', summary: 'Every workspace by owner, and giving one a new owner', icon: Folder02Icon },
    { id: 'admin-audit', label: 'Audit', summary: 'What admins have done, and may do', icon: SearchList01Icon },
    { id: 'admin-reports', label: 'Reports', summary: 'Feedback users reported, and their threads', icon: Bug01Icon },
    { id: 'admin-updates', label: 'Updates', summary: 'New releases of this deployment', icon: RefreshCwIcon },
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
 * address where `href` gives one, and the tools' apps after the user's own parts, in their list. Reports is left out
 * unless `reports` (see useFeedbackReportsShown).
 */
export const settingsNavGroups = (href?: (section: SettingsSection) => string, admin = false, reports = true, apps: SettingsApp[] = []) => {
  const parts = (group: SectionGroup) => ({
    label: group.label,
    items: group.sections
      .filter((section) => reports || section.id !== 'admin-reports')
      .map((section) => ({ ...section, href: href?.(section.id) })),
  })
  const own = parts(SETTINGS_GROUP)
  const appItems = apps.map(({ id, title, iconUrl, href: appHref }) => ({ id: appNavId(id), label: title, icon: AppWindowIcon, iconUrl, href: appHref }))
  return [{ ...own, items: [...own.items, ...appItems] }, ...(admin ? [parts(ADMIN_GROUP)] : [])]
}

export const sectionInfo = (id: SettingsSection): SectionInfo =>
  [SETTINGS_GROUP, ADMIN_GROUP].flatMap(({ sections }) => sections).find((section) => section.id === id)!
