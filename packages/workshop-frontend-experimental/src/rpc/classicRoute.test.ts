import { describe, expect, it } from 'vitest'
import { classicRoute } from './classicRoute'

describe('classicRoute', () => {
  it('puts a chat on its workspace page, with the output beside it', () => {
    expect(classicRoute('/workspace/ws1/chat/7', '')).toBe('/workspace/ws1?chat=7')
    expect(classicRoute('/workspace/ws1/chat/7', '?open=12')).toBe('/workspace/ws1?chat=7&w=12')
    expect(classicRoute('/workspace/ws1/chat/7/settings', '?tab=general')).toBe('/workspace/ws1?chat=7')
  })

  it('reads ?open= quoted as well as bare, and drops a file, which the old UI has no place for', () => {
    expect(classicRoute('/workspace/ws1/chat/7', '?open=%2212%22')).toBe('/workspace/ws1?chat=7&w=12')
    expect(classicRoute('/workspace/ws1/chat/7', '?open=file-abc')).toBe('/workspace/ws1?chat=7')
    expect(classicRoute('/workspace/ws1', '?open=0&tab=library')).toBe('/workspace/ws1?w=0')
  })

  it('keeps where the user is in the gadget shown, which the old UI names the same way', () => {
    expect(classicRoute('/workspace/ws1/chat/7', '?open=12&at=sheet%2Fq3%2Fcell%2FB7')).toBe('/workspace/ws1?chat=7&w=12&at=sheet%2Fq3%2Fcell%2FB7')
    expect(classicRoute('/app/ws1-12', '?at=slide-3')).toBe('/workspace/ws1?w=12&at=slide-3')
    // A spot that is all digits stays the words it is, as each router writes it.
    expect(classicRoute('/workspace/ws1', '?open=12&at=%2242%22')).toBe('/workspace/ws1?w=12&at=%2242%22')
    // It is the gadget's, and means nothing without one.
    expect(classicRoute('/workspace/ws1/chat/7', '?at=sheet%2Fq3')).toBe('/workspace/ws1?chat=7')
    expect(classicRoute('/workspace/ws1/chat/7', '?open=file-abc&at=sheet%2Fq3')).toBe('/workspace/ws1?chat=7')
  })

  it('keeps a workspace page, a new chat in it and its agents on the workspace page', () => {
    expect(classicRoute('/workspace/ws1', '')).toBe('/workspace/ws1')
    expect(classicRoute('/workspace/ws1/', '')).toBe('/workspace/ws1')
    expect(classicRoute('/workspace/ws1/new', '?open=3')).toBe('/workspace/ws1?w=3')
    expect(classicRoute('/workspace/ws1/agent/5', '')).toBe('/workspace/ws1')
    expect(classicRoute('/', '?workspace=ws1&open=3')).toBe('/workspace/ws1?w=3')
  })

  it('shows an item’s own page as its workspace page with it beside the chat it came from', () => {
    expect(classicRoute('/app/ws1-12', '')).toBe('/workspace/ws1?w=12')
    expect(classicRoute('/library/ws1-12', '?chat=4')).toBe('/workspace/ws1?chat=4&w=12')
    expect(classicRoute('/app/ws1-12/settings', '')).toBe('/workspace/ws1?w=12')
    expect(classicRoute('/library/ws1-file-abc', '?chat=4')).toBe('/workspace/ws1?chat=4')
  })

  it('keeps a link page, the same page there, at the spot the user is at in it', () => {
    const page = '/gadget/0123456789abcdefABCDEF'
    expect(classicRoute(page, '')).toBe(page)
    expect(classicRoute(page, '?at=slide-3')).toBe(`${page}?at=slide-3`)
    expect(classicRoute(page, '?at=sheet%2Fq3%2Fcell%2FB7')).toBe(`${page}?at=sheet%2Fq3%2Fcell%2FB7`)
    // A spot that is all digits is written so that it is read back as the words it is.
    expect(classicRoute(page, '?at=%2242%22')).toBe(`${page}?at=%2242%22`)
    // A url id names no gadget on an app's page here.
    expect(classicRoute('/app/0123456789abcdefABCDEF', '')).toBe('/')
    expect(classicRoute(`${page}/more`, '')).toBe('/')
    expect(classicRoute('/gadget/%', '')).toBe('/')
  })

  it('goes to the old UI’s page of the same name', () => {
    expect(classicRoute('/library', '?tab=starred')).toBe('/outputs')
    expect(classicRoute('/library/templates', '')).toBe('/blueprints')
    expect(classicRoute('/library/templates/abc', '')).toBe('/blueprint/abc')
    expect(classicRoute('/apps/context', '')).toBe('/gatekeepers/context')
    expect(classicRoute('/apps/context/collections/c1/files/docs/config.json', '')).toBe(
      '/gatekeepers/context/collections/c1/files/docs/config.json',
    )
    expect(classicRoute('/connections', '?open=github')).toBe('/gatekeepers')
    expect(classicRoute('/workspaces', '')).toBe('/workspaces')
    expect(classicRoute('/feedback', '?report=r-1')).toBe('/feedback?report=r-1')
    expect(classicRoute('/feedback', '')).toBe('/feedback')
    expect(classicRoute('/settings', '?section=preferences')).toBe('/profile')
    expect(classicRoute('/admin', '?section=services')).toBe('/admin?tab=gatekeepers')
    expect(classicRoute('/admin', '?section=sign-up')).toBe('/admin?tab=access')
    // What the old UI has no tab for is its admin page as it opens.
    expect(classicRoute('/admin', '')).toBe('/admin')
    expect(classicRoute('/admin', '?section=directory&workspace=ws-1')).toBe('/admin')
    expect(classicRoute('/admin', '?section=toString')).toBe('/admin')
    expect(classicRoute('/settings', '?section=models')).toBe('/providers')
  })

  it('keeps what the audit log is narrowed to, which the old UI has in its address too', () => {
    expect(classicRoute('/admin', '?section=audit')).toBe('/admin?tab=audit')
    expect(classicRoute('/admin', '?section=audit&kind=grant&pending=true')).toBe('/admin?tab=audit&kind=grant&pending=true')
    expect(classicRoute('/admin', '?section=audit&admin=ada&bogus=1&exposed=nothing')).toBe('/admin?tab=audit&admin=ada')
    // A name that reads as a number is quoted, as the old UI's router takes only a string for one.
    expect(classicRoute('/admin', '?section=audit&admin=42')).toBe('/admin?tab=audit&admin=%2242%22')
    // Another part's address keeps none, though it is the old UI's Audit tab that has what it sets.
    expect(classicRoute('/admin', '?section=sign-up&kind=grant')).toBe('/admin?tab=access')
    expect(classicRoute('/admin', '?section=access&kind=grant')).toBe('/admin?tab=audit')
  })

  it('keeps the report its Reports part has open', () => {
    expect(classicRoute('/admin', '?section=reports&report=r-1')).toBe('/admin?tab=reports&report=r-1')
    expect(classicRoute('/admin', '?section=reports')).toBe('/admin?tab=reports')
    expect(classicRoute('/admin', '?section=audit&workspace=ws-1')).toBe('/admin?tab=audit&workspace=ws-1')
  })

  it('goes home for a page the old UI has nothing like', () => {
    expect(classicRoute('/', '')).toBe('/')
    expect(classicRoute('/', '?format=doc')).toBe('/')
    expect(classicRoute('/automations', '')).toBe('/')
    expect(classicRoute('/library/nothing', '')).toBe('/')
    expect(classicRoute('/gallery', '')).toBe('/')
    expect(classicRoute('/workspace/ws1/chat/7/extra', '')).toBe('/')
  })
})
