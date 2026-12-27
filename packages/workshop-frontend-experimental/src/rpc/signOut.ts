import { browserPushSupport, disableBrowserPush } from '@/notifications/browserPush'
import { codeDrafts } from '@/gadgets/codeDrafts'
import { endKeptDrafts, keepWrittenDraftsAgain } from '@/prefs/keptDrafts'
import { readServerConfig } from './serverConfig'
import { clearToken } from './token'
import { forgetWorkspaceUrlIds } from '@/workspaces/workspaceUrlIds'

/** Where signing out of Cloudflare Access goes, which ends its session too. */
const CF_ACCESS_LOGOUT = '/cdn-cgi/access/logout'

/**
 * Signs out of this device: the session's token is forgotten, this browser stops being sent the
 * account's notifications, which on a shared computer would show their chats to whoever is next,
 * and the app starts over from its first page, so that nothing the account had on screen or in
 * memory stays behind, nor the drafts kept here between visits (`prefs/keptDrafts`) or the
 * workspace url ids this account was told (`workspaces/workspaceUrlIds`). Behind Cloudflare
 * Access (`ServerConfig.authMode`), which would only sign the user in again, it signs out of
 * Access instead.
 */
export const signOut = async () => {
  clearToken()
  forgetWorkspaceUrlIds()
  // Before anything is waited for, as the page is still up meanwhile. It is sure to go unless
  // the browser asks first, which it does over a gadget's unsaved code, and is told to stay.
  endKeptDrafts(!codeDrafts.any)
  // Code may be changed while this waits, so it is asked again as the page starts to go, which
  // is when the browser decides whether to ask: a page that may stay keeps what is written in it.
  window.addEventListener('beforeunload', () => {
    if (codeDrafts.any) keepWrittenDraftsAgain()
  }, { once: true })
  if (browserPushSupport() === 'supported') await disableBrowserPush().catch(() => {})
  // Read when the user signed in, so it is known here.
  const config = await readServerConfig()?.catch(() => undefined)
  window.location.assign(config?.authMode === 'cfAccess' ? CF_ACCESS_LOGOUT : '/')
}
