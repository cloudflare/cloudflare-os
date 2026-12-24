import {
  AiMagicIcon, Brain03Icon, Bug01Icon, ConnectIcon, DashboardCircleIcon, PaintBoardIcon, RefreshCwIcon, SearchList01Icon, SecurityCheckIcon,
  UserAdd01Icon, UserMultiple02Icon, type Icon,
} from '@/components/icons'

/** The parts of the admin area, by what each is called in the page's address (`?section=`). */
export const ADMIN_SECTION_IDS = [
  'overview',
  'reports',
  'directory',
  'branding',
  'sign-up',
  'services',
  'agents',
  'models',
  'audit',
  'access',
  'updates',
] as const

export type AdminSection = (typeof ADMIN_SECTION_IDS)[number]

export const isAdminSection = (value: unknown): value is AdminSection =>
  ADMIN_SECTION_IDS.includes(value as AdminSection)

/** The part shown where none is named and there is room for one beside the list of them. */
export const FIRST_ADMIN_SECTION: AdminSection = 'overview'

type SectionInfo = {
  id: AdminSection
  label: string
  /** What is in it, in a few words: under its name in the list of the parts. */
  summary: string
  icon: Icon
}

/**
 * The parts by what an admin comes to do: see what needs them, help someone, set the deployment
 * up, and check on what admins did. The first has no heading over it, as it is the way in.
 */
export const ADMIN_GROUPS: { label?: string; sections: SectionInfo[] }[] = [
  {
    sections: [
      { id: 'overview', label: 'Overview', summary: 'What needs an admin, and how this deployment is set up', icon: DashboardCircleIcon },
    ],
  },
  {
    label: 'Support',
    sections: [
      { id: 'reports', label: 'Reports', summary: 'Feedback people reported, and their threads', icon: Bug01Icon },
      { id: 'directory', label: 'People and workspaces', summary: 'Find an account or a workspace and look into it', icon: UserMultiple02Icon },
    ],
  },
  {
    label: 'Setup',
    sections: [
      { id: 'branding', label: 'Branding and notices', summary: 'Name, logo, color and what is said across the top', icon: PaintBoardIcon },
      { id: 'sign-up', label: 'Sign-up and sharing', summary: 'Sign-ups, finding people and view-only sharing', icon: UserAdd01Icon },
      { id: 'services', label: 'Services', summary: 'Which services and resources are offered', icon: ConnectIcon },
      { id: 'agents', label: 'Agents', summary: 'What agents are told, and the formats they prefer', icon: AiMagicIcon },
      { id: 'models', label: 'Models', summary: 'Models and providers through AI Gateway', icon: Brain03Icon },
    ],
  },
  {
    label: 'Oversight',
    sections: [
      { id: 'audit', label: 'Audit log', summary: 'What admins have done', icon: SearchList01Icon },
      { id: 'access', label: 'Admin access', summary: 'Content requests, and how far admins may look', icon: SecurityCheckIcon },
      { id: 'updates', label: 'Updates', summary: 'New releases of this deployment', icon: RefreshCwIcon },
    ],
  },
]

/**
 * What decides which parts are listed and what is said beside them: a part the deployment has
 * nothing for is left out, and one where something waits says how much.
 */
export type AdminNavState = {
  /** Whether the deployment takes feedback reports, and this admin is shown them. */
  reports: boolean
  /** Whether the deployment provides models through AI Gateway. Listed until it is known not to. */
  gatewayModels?: boolean
  /** Whether the deploy flow installed the deployment, so that it is updated from here. Listed until it is known not to be. */
  updates?: boolean
  /** How many open feedback reports no admin has taken. */
  unassignedReports?: number
  /** How many requests to read a workspace's content wait for a decision. */
  pendingRequests?: number
  /** Whether a newer release is out. */
  updateAvailable?: boolean
}

const listed = (id: AdminSection, state: AdminNavState) =>
  id === 'reports' ? state.reports : id === 'models' ? state.gatewayModels !== false : id === 'updates' ? state.updates !== false : true

/**
 * The parts as the ways to them list them (`SettingsSidebar`, `SettingsMenu`), each with its
 * address where `href` gives one, and with what waits in it.
 */
export const adminNavGroups = (state: AdminNavState, href?: (section: AdminSection) => string) =>
  ADMIN_GROUPS.map(({ label, sections }) => ({
    label,
    items: sections.filter(({ id }) => listed(id, state)).map((section) => ({
      ...section,
      href: href?.(section.id),
      waiting: section.id === 'reports' ? state.unassignedReports : section.id === 'access' ? state.pendingRequests : undefined,
      marked: section.id === 'updates' && state.updateAvailable === true,
    })),
  })).filter(({ items }) => items.length > 0)

export const adminSectionInfo = (id: AdminSection): SectionInfo =>
  ADMIN_GROUPS.flatMap(({ sections }) => sections).find((section) => section.id === id)!
