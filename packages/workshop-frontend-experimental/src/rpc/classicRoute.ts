import { defaultParseSearch, defaultStringifySearch } from '@tanstack/react-router'
import { parseAsideRef, parseGadgetLinkId, parseItemPageId, validateSpotParam } from '@/aside/asideItems'
import { asRouted } from '@/routedSearch'
import { auditFilterOf } from '@/settings/admin/audit/auditFilter'
import { openReportOf } from '@/settings/admin/reports/reportFilter'

/** Pages that are a page of their own in the old UI too, under the name they have there. */
const PAGES: Record<string, string> = {
  '/workspaces': '/workspaces',
  '/library': '/outputs',
  '/library/templates': '/blueprints',
  '/connections': '/gatekeepers',
  '/feedback': '/feedback',
  '/signup': '/signup',
}

// The admin's parts of the settings are the old UI's admin page, a tab each; the rest its profile.
const ADMIN_TABS: Record<string, string> = {
  'admin-general': 'general',
  'admin-services': 'gatekeepers',
  'admin-formats': 'formats',
  'admin-models': 'models',
  'admin-access': 'access',
  'admin-audit': 'audit',
  'admin-reports': 'reports',
  'admin-updates': 'updates',
}

// A workspace's page in the old UI, `id` as it is written in a path, with its chat and the output
// shown beside it (`?open=` here, `?w=` there), where those are what they would be there, and
// where the user is in that output (`?at=`, here and there). A file is shown in no such place.
const workspacePage = (id: string, chat: unknown, open: unknown, at?: unknown) => {
  const query = new URLSearchParams()
  const chatId = String(chat ?? '')
  if (/^\d+$/.test(chatId)) query.set('chat', chatId)
  const ref = parseAsideRef(open)
  const spot = validateSpotParam(at)
  if (ref?.kind === 'output') query.set('w', String(ref.workpieceId))
  if (ref?.kind === 'output' && spot !== undefined) query.set('at', asRouted(spot))
  const written = query.toString()
  return `/workspace/${id}${written ? `?${written}` : ''}`
}

/**
 * Where the old UI shows what a page of this app does, as the address to go to on switching to
 * it: what `legacyTarget` does the other way round. A chat is `?chat=` on its workspace's page
 * there, and an item's own page is its workspace's page with the item shown. A page the old UI has
 * nothing like goes to its home page.
 */
export const classicRoute = (pathname: string, search: string): string => {
  const path = pathname.replace(/\/+$/, '') || '/'
  // Read as the router reads it, which takes `?open=12` and `?open=%2212%22` alike.
  const query: Record<string, unknown> = defaultParseSearch(search)
  // The report open on Feedback, which the old page keeps in its address too.
  if (path === '/feedback' && (typeof query.report === 'string' || typeof query.report === 'number') && String(query.report) !== '') {
    return `/feedback?report=${encodeURIComponent(String(query.report))}`
  }
  if (PAGES[path]) return PAGES[path]
  if (path === '/settings') {
    // Its AI models page, which is a part of the settings here.
    if (query.section === 'models') return '/providers'
    const tab = typeof query.section === 'string' ? ADMIN_TABS[query.section] : undefined
    if (!tab) return '/profile'
    // The audit log's filters are in its address there too, under the same names, written as its
    // router writes them, and so is the report its Reports tab has open.
    return `/admin${defaultStringifySearch({ tab, ...(tab === 'audit' && auditFilterOf(query)), ...(tab === 'reports' && openReportOf(query)) })}`
  }
  // A new chat in a workspace starts on that workspace's page there.
  if (path === '/') return query.workspace ? workspacePage(encodeURIComponent(String(query.workspace)), undefined, query.open, query.at) : '/'

  const template = /^\/library\/templates\/([^/]+)$/.exec(path)
  if (template) return `/blueprint/${template[1]}`
  // A gatekeeper's app, and a place in it after that, which the app is opened at there too.
  const app = /^\/apps\/([^/]+)(\/.*)?$/.exec(path)
  if (app) return `/gatekeepers/${app[1]}${app[2] ?? ''}`
  // A chat, and its settings. A new chat and an agent are the workspace's page.
  const chat = /^\/workspace\/([^/]+)\/chat\/([^/]+)(?:\/settings)?$/.exec(path)
  if (chat) return workspacePage(chat[1]!, chat[2], query.open, query.at)
  const workspace = /^\/workspace\/([^/]+)(?:\/new|\/agent\/[^/]+)?$/.exec(path)
  if (workspace) return workspacePage(workspace[1]!, undefined, query.open, query.at)
  // A link to one gadget alone is the same page there, which opens it alone too, at the spot the
  // user is at in it, written as a workspace page's is.
  const link = /^\/gadget\/([^/]+)$/.exec(path)
  if (link && parseGadgetLinkId(link[1]!)) {
    const spot = validateSpotParam(query.at)
    return `/gadget/${link[1]}${spot === undefined ? '' : `?${new URLSearchParams({ at: asRouted(spot) })}`}`
  }
  // An item's own page, and its settings. Its id is as it is written in the path, the workspace's too.
  const item = /^\/(?:app|library)\/([^/]+)(?:\/settings)?$/.exec(path)
  const named = item && parseItemPageId(item[1]!)
  if (named) {
    const open = named.ref.kind === 'output' ? named.ref.workpieceId : undefined
    return workspacePage(named.workspaceId, query.chat, open, query.at)
  }
  return '/'
}
