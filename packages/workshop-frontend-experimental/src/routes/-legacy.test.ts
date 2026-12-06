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

  it('keeps the fragment, which a shared link has its key in', () => {
    expect(legacyTarget('/workspace/abc', { w: 12 }, 'share=k3y')).toEqual({ href: '/workspace/abc?open=12#share=k3y' })
    expect(legacyTarget('/gadget/abc', {}, 'share=k3y')).toEqual({ href: '/workspace/abc#share=k3y' })
    expect(legacyTarget('/workspace/abc', {}, 'share=k3y')).toBeUndefined()
  })

  it('takes a workspace from its oldest address', () => {
    expect(legacyTarget('/gadget/abc', {})).toEqual({ href: '/workspace/abc' })
    expect(legacyTarget('/gadget/abc', { chat: 2 })).toEqual({ href: '/workspace/abc/chat/2' })
  })

  it('leaves current addresses alone', () => {
    expect(legacyTarget('/workspace/abc', {})).toBeUndefined()
    expect(legacyTarget('/workspace/abc', { chat: 'x' })).toBeUndefined()
    expect(legacyTarget('/workspace/abc/chat/4', { chat: 4 })).toBeUndefined()
    expect(legacyTarget('/library', {})).toBeUndefined()
    // Issues is where the old UI has it, which the reports' notifications link to.
    expect(legacyTarget('/issues', { report: 'r-1' })).toBeUndefined()
    expect(legacyTarget('/', {})).toBeUndefined()
    // A template's shared link, which whoever is signed out reads too.
    expect(legacyTarget('/blueprint/b-1', {})).toBeUndefined()
  })

  it('renames the old pages', () => {
    expect(legacyTarget('/blueprints', {})).toEqual({ href: '/library/templates' })
    expect(legacyTarget('/gatekeepers', {})).toEqual({ href: '/connections' })
    expect(legacyTarget('/profile/', {})).toEqual({ href: '/settings' })
  })

  it('opens the admin page’s tab as its part of the settings', () => {
    expect(legacyTarget('/admin', { tab: 'audit' })).toEqual({ href: '/settings?section=admin-audit' })
    expect(legacyTarget('/admin', { tab: 'gatekeepers' })).toEqual({ href: '/settings?section=admin-services' })
    // An issue report's own link, which its notification has, and its workspace's records.
    expect(legacyTarget('/admin', { tab: 'reports', report: 'r-1' })).toEqual({ href: '/settings?section=admin-reports&report=r-1' })
    expect(legacyTarget('/admin', { tab: 'audit', workspace: 'ws 1' })).toEqual({ href: '/settings?section=admin-audit&workspace=ws%201' })
    expect(legacyTarget('/admin', { tab: 'reports', workspace: 'ws-1' })).toEqual({ href: '/settings?section=admin-reports' })
    expect(legacyTarget('/admin/', {})).toEqual({ href: '/settings?section=admin-general' })
    expect(legacyTarget('/admin', { tab: 'toString' })).toEqual({ href: '/settings?section=admin-general' })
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
    for (const [pathname, search] of [['/workspace/ws1/chat/7', '?open=12'], ['/workspace/ws1', '?open=3'], ['/settings', '?section=admin-audit'], ['/settings', '?section=admin-services']] as const) {
      const url = new URL(classicRoute(pathname, search), 'https://workshop.example')
      expect(legacyTarget(url.pathname, defaultParseSearch(url.search))?.href).toBe(`${pathname}${search}`)
    }
  })
})
