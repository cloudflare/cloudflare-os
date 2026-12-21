import { describe, expect, it } from 'vitest'
import { defaultParseSearch } from '@tanstack/react-router'
import { classicRoute } from '@/rpc/classicRoute'
import { legacyTarget } from './-legacy'

describe('legacyTarget', () => {
  it('opens the chat a notification links to', () => {
    expect(legacyTarget('/workspace/abc', { chat: 4, showChat: true })).toEqual({ href: '/workspace/abc/chat/4' })
    expect(legacyTarget('/workspace/abc', { chat: '4' })).toEqual({ href: '/workspace/abc/chat/4' })
  })

  it('keeps the gadget shown beside it', () => {
    expect(legacyTarget('/workspace/abc', { chat: 4, w: 12 })).toEqual({ href: '/workspace/abc/chat/4?open=12' })
    expect(legacyTarget('/workspace/abc', { w: 12 })).toEqual({ href: '/workspace/abc?open=12' })
  })

  it('keeps where the user was in that gadget, which is nothing without one', () => {
    expect(legacyTarget('/workspace/abc', { chat: 4, w: 12, at: 'sheet/q3/cell/B7' })).toEqual({ href: '/workspace/abc/chat/4?open=12&at=sheet%2Fq3%2Fcell%2FB7' })
    // A spot that is all digits is written so that it is read back as the words it is.
    expect(legacyTarget('/workspace/abc', { w: 12, at: '42' })).toEqual({ href: '/workspace/abc?open=12&at=%2242%22' })
    expect(legacyTarget('/workspace/abc', { w: 12, at: 42 })).toEqual({ href: '/workspace/abc?open=12' })
    expect(legacyTarget('/workspace/abc', { chat: 4, at: 'sheet/q3' })).toEqual({ href: '/workspace/abc/chat/4' })
  })

  it('keeps the fragment, which a shared link has its key in', () => {
    expect(legacyTarget('/workspace/abc', { w: 12 }, 'share=k3y')).toEqual({ href: '/workspace/abc?open=12#share=k3y' })
    expect(legacyTarget('/gadget/abc', {}, 'share=k3y')).toEqual({ href: '/workspace/abc#share=k3y' })
    expect(legacyTarget('/workspace/abc', {}, 'share=k3y')).toBeUndefined()
  })

  it('takes a workspace from its oldest address', () => {
    expect(legacyTarget('/gadget/abc', {})).toEqual({ href: '/workspace/abc' })
    expect(legacyTarget('/gadget/abc', { chat: 2 })).toEqual({ href: '/workspace/abc/chat/2' })
  })

  it('leaves a link to one gadget alone where it is, the same page in both apps, with the key it carries', () => {
    const urlId = '0123456789abcdefABCDEF'
    expect(legacyTarget(`/gadget/${urlId}`, {})).toBeUndefined()
    expect(legacyTarget(`/gadget/${urlId}/`, { at: 'slide-3' }, 'share=k3y')).toBeUndefined()
    // Anything else is no url id, and is the workspace's address it always was: a workspace's
    // own id, which is longer, with what it showed and the key it carried.
    const workspaceId = 'a'.repeat(64)
    expect(legacyTarget(`/gadget/${workspaceId}`, { w: 12 }, 'share=k3y')).toEqual({ href: `/workspace/${workspaceId}?open=12#share=k3y` })
    // Nor is a path with more after it, or with malformed escapes, which are never read as one.
    expect(legacyTarget(`/gadget/${urlId}/more`, {})).toBeUndefined()
    expect(legacyTarget('/gadget/%', {})).toEqual({ href: '/workspace/%' })
    // As the old UI is given a link page, so it is had back.
    const url = new URL(classicRoute(`/gadget/${urlId}`, '?at=slide-3'), 'https://workshop.example')
    expect(`${url.pathname}${url.search}`).toBe(`/gadget/${urlId}?at=slide-3`)
    expect(legacyTarget(url.pathname, defaultParseSearch(url.search))).toBeUndefined()
  })

  it('leaves current addresses alone', () => {
    expect(legacyTarget('/workspace/abc', {})).toBeUndefined()
    expect(legacyTarget('/workspace/abc', { chat: 'x' })).toBeUndefined()
    expect(legacyTarget('/workspace/abc/chat/4', { chat: 4 })).toBeUndefined()
    expect(legacyTarget('/library', {})).toBeUndefined()
    // Feedback is where the old UI has it, which the reports' notifications link to.
    expect(legacyTarget('/feedback', { report: 'r-1' })).toBeUndefined()
    expect(legacyTarget('/', {})).toBeUndefined()
    // A prompt link, whose words home's own search keeps (`promptFromSearch`).
    expect(legacyTarget('/', { prompt: 'Create a daily brief.' })).toBeUndefined()
    // A template's shared link, which whoever is signed out reads too.
    expect(legacyTarget('/blueprint/b-1', {})).toBeUndefined()
  })

  it('renames the old pages', () => {
    expect(legacyTarget('/blueprints', {})).toEqual({ href: '/library/templates' })
    expect(legacyTarget('/gatekeepers', {})).toEqual({ href: '/connections' })
    expect(legacyTarget('/profile/', {})).toEqual({ href: '/settings' })
  })

  it('opens the old AI models page as the models part of the settings', () => {
    expect(legacyTarget('/providers', {})).toEqual({ href: '/settings?section=models' })
    expect(legacyTarget('/providers/', {})).toEqual({ href: '/settings?section=models' })
  })

  it('opens the admin page’s tab as the admin area’s part', () => {
    expect(legacyTarget('/admin', { tab: 'audit' })).toEqual({ href: '/admin?section=audit' })
    expect(legacyTarget('/admin', { tab: 'gatekeepers' })).toEqual({ href: '/admin?section=services' })
    expect(legacyTarget('/admin', { tab: 'access' })).toEqual({ href: '/admin?section=sign-up' })
    // A feedback report's own link, which its notification has, and its workspace's records.
    expect(legacyTarget('/admin', { tab: 'reports', report: 'r-1' })).toEqual({ href: '/admin?section=reports&report=r-1' })
    expect(legacyTarget('/admin', { tab: 'audit', workspace: 'ws-1' })).toEqual({ href: '/admin?section=audit&workspace=ws-1' })
    expect(legacyTarget('/admin', { tab: 'reports', workspace: 'ws-1' })).toEqual({ href: '/admin?section=reports' })
    // A tab the old page did not have is the admin area as it opens.
    expect(legacyTarget('/admin', { tab: 'toString' })).toEqual({ href: '/admin' })
  })

  it('leaves the admin area’s own addresses, which name no tab, as they are', () => {
    expect(legacyTarget('/admin', {})).toBeUndefined()
    expect(legacyTarget('/admin/', {})).toBeUndefined()
    expect(legacyTarget('/admin', { section: 'audit', kind: 'grant' })).toBeUndefined()
  })

  it('opens what was once the admin’s part of the settings in the admin area', () => {
    expect(legacyTarget('/settings', { section: 'admin-general' })).toEqual({ href: '/admin?section=branding' })
    expect(legacyTarget('/settings', { section: 'admin-formats' })).toEqual({ href: '/admin?section=agents' })
    expect(legacyTarget('/settings', { section: 'admin-audit', kind: 'grant', pending: true })).toEqual({ href: '/admin?section=audit&kind=grant&pending=true' })
    expect(legacyTarget('/settings', { section: 'admin-reports', report: 'r-1' })).toEqual({ href: '/admin?section=reports&report=r-1' })
    // The user's own parts are where they were.
    expect(legacyTarget('/settings', { section: 'models' })).toBeUndefined()
    expect(legacyTarget('/settings', { section: 'toString' })).toBeUndefined()
  })

  it('keeps what the old audit log was narrowed to, and only on the audit log', () => {
    expect(legacyTarget('/admin', { tab: 'audit', kind: 'grant', pending: true })).toEqual({ href: '/admin?section=audit&kind=grant&pending=true' })
    expect(legacyTarget('/admin', { tab: 'audit', admin: 'ada@example.com', owner: 'grace', exposed: 'content' }))
      .toEqual({ href: '/admin?section=audit&admin=ada%40example.com&owner=grace&exposed=content' })
    // What is malformed is left out, as the log would leave it out.
    expect(legacyTarget('/admin', { tab: 'audit', kind: 'everything', method: 'describe', pending: 'yes' })).toEqual({ href: '/admin?section=audit&method=describe' })
    expect(legacyTarget('/admin', { tab: 'access', kind: 'grant' })).toEqual({ href: '/admin?section=sign-up' })
  })

  it('writes a narrowed audit log’s address as the admin area reads it back', () => {
    const href = legacyTarget('/admin', { tab: 'audit', admin: 'Ada Lovelace', workspace: 'ws 1&2', method: 'describe', pending: true })!.href
    expect(defaultParseSearch(new URL(href, 'https://workshop.example').search))
      .toEqual({ section: 'audit', admin: 'Ada Lovelace', workspace: 'ws 1&2', method: 'describe', pending: true })
  })

  it('opens the agent’s run shown in place of the chat', () => {
    expect(legacyTarget('/workspace/abc', { chat: 2, agent: 7, w: 0 })).toEqual({ href: '/workspace/abc/chat/7?open=0' })
    expect(legacyTarget('/workspace/abc', { agent: '7' })).toEqual({ href: '/workspace/abc/chat/7' })
    expect(legacyTarget('/workspace/abc', { chat: 2, agent: 'x' })).toEqual({ href: '/workspace/abc/chat/2' })
  })

  it('opens a gatekeeper’s app where the old address was in it', () => {
    expect(legacyTarget('/gatekeepers/example', {})).toEqual({ href: '/apps/example' })
    expect(legacyTarget('/gatekeepers/example/', {})).toEqual({ href: '/apps/example' })
    expect(legacyTarget('/gatekeepers/context/collections/c1/files/docs/read%20me.md', {})).toEqual({ href: '/apps/context/collections/c1/files/docs/read%20me.md' })
  })

  it('undoes the way the old UI is given an address of this one', () => {
    for (const [pathname, search] of [['/workspace/ws1/chat/7', '?open=12'], ['/workspace/ws1/chat/7', '?open=12&at=sheet%2Fq3%2Fcell%2FB7'], ['/workspace/ws1', '?open=3'], ['/admin', '?section=audit'], ['/admin', '?section=services'], ['/admin', '?section=audit&admin=ada&kind=grant&pending=true'], ['/settings', '?section=models']] as const) {
      const url = new URL(classicRoute(pathname, search), 'https://workshop.example')
      expect(legacyTarget(url.pathname, defaultParseSearch(url.search))?.href).toBe(`${pathname}${search}`)
    }
  })
})
