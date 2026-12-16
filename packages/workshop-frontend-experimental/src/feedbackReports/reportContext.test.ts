// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { aboutText, feedbackReportContext, reportAccessOf, reportAppVersion, reportOffers } from './reportContext'

describe('feedbackReportContext', () => {
  it('sends the ids it holds and the version, and keeps what the reporter is to the workspace', () => {
    expect(feedbackReportContext({ workspace: { id: 'ws-1', access: 'owner' }, chatId: 3, gadgetId: 7 }, 'app @ 1.2'))
      .toStrictEqual({ workspaceId: 'ws-1', chatId: 3, gadgetId: 7, appVersion: 'app @ 1.2' })
    expect(feedbackReportContext({}, undefined)).toStrictEqual({})
  })
})

// A page whose entry script is `script`, or one with none.
const page = (script?: string) => {
  const doc = document.implementation.createHTMLDocument()
  if (script !== undefined) doc.head.innerHTML = `<script type="module" src="${script}"></script>`
  return doc
}

describe('reportAppVersion', () => {
  it('names the page’s build, then the backend, leaving out what is not known', () => {
    expect(reportAppVersion('2026.12.1', page('/assets/index-abc.js'))).toBe('/assets/index-abc.js @ 2026.12.1')
    expect(reportAppVersion(undefined, page('/assets/index-abc.js'))).toBe('/assets/index-abc.js')
    expect(reportAppVersion('2026.12.1', page())).toBe('2026.12.1')
    expect(reportAppVersion(undefined, page())).toBeUndefined()
  })
})

describe('reportAccessOf', () => {
  const owner = { type: 'user' as const, id: 'olga', name: 'Olga' }

  it('is the owner of a workspace that names none', () => {
    expect(reportAccessOf({})).toBe('owner')
    expect(reportAccessOf({ role: 'build', ownerInvitesOnly: true })).toBe('owner')
  })

  it('is an editor where they build in someone else’s, unless only its owner adds people to it', () => {
    expect(reportAccessOf({ owner, role: 'build' })).toBe('edit')
    // A role that is absent is "build".
    expect(reportAccessOf({ owner })).toBe('edit')
    expect(reportAccessOf({ owner, role: 'build', ownerInvitesOnly: true })).toBe('view')
  })

  it('is a viewer where they only use it, and of a workspace that is not read yet', () => {
    expect(reportAccessOf({ owner, role: 'use' })).toBe('view')
    expect(reportAccessOf(undefined)).toBe('view')
  })
})

const inWorkspace = (access: 'owner' | 'edit' | 'view') => ({ workspace: { id: 'ws-1', access } })

describe('reportOffers', () => {
  it.each([
    ['outside a workspace, all of the user’s workspaces to tick', {}, { workspace: 'none', account: true }],
    ['the owner, the workspace’s content given and all of theirs to tick', inWorkspace('owner'), { workspace: 'given', account: true }],
    ['an editor, the workspace’s content given and nothing to tick', inWorkspace('edit'), { workspace: 'given', account: false }],
    ['a viewer, the workspace’s content out of reach', inWorkspace('view'), { workspace: 'unavailable', account: false }],
  ] as const)('offers %s', (_who, context, offers) => {
    expect(reportOffers(context, true)).toStrictEqual(offers)
  })

  it.each([{}, inWorkspace('owner'), inWorkspace('edit'), inWorkspace('view')])('offers nothing where the deployment lets no content be read (%j)', (context) => {
    expect(reportOffers(context, false)).toStrictEqual({ workspace: 'none', account: false })
  })
})

describe('aboutText', () => {
  it('names the workspace, then what was open in it, and nothing outside one', () => {
    expect(aboutText({ workspace: { id: 'ws-1', access: 'owner', title: 'Plans' }, chatId: 3, gadgetId: 7 })).toBe('Plans, its open chat, its gadget')
    expect(aboutText({ workspace: { id: 'ws-1', access: 'view' } })).toBe('A workspace')
    expect(aboutText({})).toBeUndefined()
  })
})
