import { defaultStringifySearch } from '@tanstack/react-router'
import { parseGadgetLinkId, validateSpotParam } from '@/aside/asideItems'
import { auditFilterOf } from '@/settings/admin/audit/auditFilter'
import { openReportOf } from '@/settings/admin/reports/reportFilter'

/**
 * Where an address of the old Workshop goes now, so that links people kept, and those the server
 * still sends in notifications and emails, land somewhere sensible. Undefined for an address that
 * is current.
 */
export type LegacyTarget = { href: string }

const id = (value: unknown) => {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

/** Pages of the old Workshop that are a page of their own here too, under another name. */
const RENAMED: Record<string, string> = {
  '/blueprints': '/library/templates',
  '/explore': '/library/templates',
  '/outputs': '/library',
  '/context': '/library',
  '/gatekeepers': '/connections',
  // The old UI's AI models page, which is a part of the settings here.
  '/providers': '/settings?section=models',
  '/profile': '/settings',
  '/unread': '/',
}

// The old UI's admin page, a tab each, is the admin's parts of the settings here: what
// `classicRoute` does the other way round. No tab, or one it does not have, is its first.
const ADMIN_SECTIONS: Record<string, string> = {
  general: 'admin-general',
  gatekeepers: 'admin-services',
  formats: 'admin-formats',
  models: 'admin-models',
  access: 'admin-access',
  audit: 'admin-audit',
  reports: 'admin-reports',
  updates: 'admin-updates',
}

/**
 * The page an old address is now, without its fragment. A template's page, `/blueprint/<id>`, is
 * still where it was, as it is read by whoever is signed out too.
 */
const legacyPage = (pathname: string, search: Record<string, unknown>): string | undefined => {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (RENAMED[path]) return RENAMED[path]
  if (path === '/admin') {
    const tab = String(search.tab)
    const section = Object.hasOwn(ADMIN_SECTIONS, tab) ? ADMIN_SECTIONS[tab]! : 'admin-general'
    // The audit log's filters were in the old page's address under the names they have in this
    // one's, so a link to a narrowed log arrives narrowed. Each is a name, an id or `true`. The
    // Reports tab's had the report it had open.
    const kept = section === 'admin-audit' ? auditFilterOf(search) : section === 'admin-reports' ? openReportOf(search) : {}
    return `/settings?${new URLSearchParams(Object.entries({ section, ...kept }).map(([name, value]) => [name, String(value)]))}`
  }
  // A gatekeeper's app was at /gatekeepers/<id>, and a place in it after that, which the app is opened at.
  const app = /^\/gatekeepers\/([^/]+)(\/.*)?$/.exec(path)
  if (app) return `/apps/${app[1]}${app[2] ?? ''}`

  // A link to one gadget alone, `/gadget/<workspace>-<urlId>`, is the same page in this app and
  // the old one (`sharedPage`), and is current: only a `/gadget/` address without a link id is old.
  const link = /^\/gadget\/([^/]+)$/.exec(path)
  if (link && parseGadgetLinkId(link[1]!)) return undefined

  // A workspace was once at /gadget/<id>, and a chat in it was ?chat=, with ?w= the gadget shown
  // beside it, ?at= where the user was in that gadget, as here, and ?agent= an agent's run shown
  // in place of the chat, which is a chat of its own here. `showChat` only said to show the chat,
  // which a chat's own page does.
  const workspace = /^\/(?:gadget|workspace)\/([^/]+)$/.exec(path)
  if (!workspace) return undefined
  const workspaceId = workspace[1]!
  const chat = id(search.agent) ?? id(search.chat)
  const open = id(search.w)
  // Written as the router writes it, so that a spot that reads as a number is still the words it is.
  const query = open === undefined ? '' : defaultStringifySearch({ open, at: validateSpotParam(search.at) })
  if (chat !== undefined) return `/workspace/${workspaceId}/chat/${chat}${query}`
  if (path.startsWith('/gadget/') || open !== undefined) return `/workspace/${workspaceId}${query}`
  return undefined
}

/**
 * Where `pathname` with `search` goes now. Its fragment (`hash`, without the `#`) goes with it:
 * a shared link's key is there (`#share=<key>`), which the page it lands on lets the viewer in by.
 */
export const legacyTarget = (pathname: string, search: Record<string, unknown>, hash = ''): LegacyTarget | undefined => {
  const page = legacyPage(pathname, search)
  if (page === undefined) return undefined
  return { href: hash ? `${page}#${hash}` : page }
}
