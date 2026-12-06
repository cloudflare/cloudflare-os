import { defaultParseSearch } from '@tanstack/react-router'
import { parseAsideRef, parseItemPageId } from '@/aside/asideItems'

/** Pages that are a page of their own in the old UI too, under the name they have there. */
const PAGES: Record<string, string> = {
  '/workspaces': '/workspaces',
  '/library': '/outputs',
  '/library/templates': '/blueprints',
  '/connections': '/gatekeepers',
  '/issues': '/issues',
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
// shown beside it (`?open=` here, `?w=` there), where those are what they would be there. A file is
// shown in no such place.
const workspacePage = (id: string, chat: unknown, open: unknown) => {
  const query = new URLSearchParams()
  const chatId = String(chat ?? '')
  if (/^\d+$/.test(chatId)) query.set('chat', chatId)
  const ref = parseAsideRef(open)
  if (ref?.kind === 'output') query.set('w', String(ref.workpieceId))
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
  // The report open on Issues, which the old page keeps in its address too.
  if (path === '/issues' && (typeof query.report === 'string' || typeof query.report === 'number') && String(query.report) !== '') {
    return `/issues?report=${encodeURIComponent(String(query.report))}`
  }
  if (PAGES[path]) return PAGES[path]
  if (path === '/settings') {
    const tab = typeof query.section === 'string' ? ADMIN_TABS[query.section] : undefined
    if (!tab) return '/profile'
    // The report open, and the workspace the log is narrowed to, which the old tabs keep in their address too.
    const kept = tab === 'reports' ? ['report', query.report] : tab === 'audit' ? ['workspace', query.workspace] : undefined
    const value = kept && (typeof kept[1] === 'string' || typeof kept[1] === 'number') && String(kept[1]) !== '' ? String(kept[1]) : undefined
    return `/admin?tab=${tab}${value === undefined ? '' : `&${kept![0]}=${encodeURIComponent(value)}`}`
  }
  // A new chat in a workspace starts on that workspace's page there.
  if (path === '/') return query.workspace ? workspacePage(encodeURIComponent(String(query.workspace)), undefined, query.open) : '/'

  const template = /^\/library\/templates\/([^/]+)$/.exec(path)
  if (template) return `/blueprint/${template[1]}`
  // A gatekeeper's app, and a place in it after that, which the app is opened at there too.
  const app = /^\/apps\/([^/]+)(\/.*)?$/.exec(path)
  if (app) return `/gatekeepers/${app[1]}${app[2] ?? ''}`
  // A chat, and its settings. A new chat and an agent are the workspace's page.
  const chat = /^\/workspace\/([^/]+)\/chat\/([^/]+)(?:\/settings)?$/.exec(path)
  if (chat) return workspacePage(chat[1]!, chat[2], query.open)
  const workspace = /^\/workspace\/([^/]+)(?:\/new|\/agent\/[^/]+)?$/.exec(path)
  if (workspace) return workspacePage(workspace[1]!, undefined, query.open)
  // An item's own page, and its settings. Its id is as it is written in the path, the workspace's too.
  const item = /^\/(?:app|library)\/([^/]+)(?:\/settings)?$/.exec(path)
  const named = item && parseItemPageId(item[1]!)
  if (named) {
    const open = named.ref.kind === 'output' ? named.ref.workpieceId : undefined
    return workspacePage(named.workspaceId, query.chat, open)
  }
  return '/'
}
