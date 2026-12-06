// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { aboutText, issueReportContext, reportAppVersion, reportOffers } from './reportContext'

describe('issueReportContext', () => {
  it('sends the ids it holds and the version, and keeps whether the workspace is owned', () => {
    expect(issueReportContext({ workspace: { id: 'ws-1', owned: true }, chatId: 3, gadgetId: 7 }, 'app @ 1.2'))
      .toStrictEqual({ workspaceId: 'ws-1', chatId: 3, gadgetId: 7, appVersion: 'app @ 1.2' })
    expect(issueReportContext({}, undefined)).toStrictEqual({})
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

describe('reportOffers', () => {
  it('offers the owner both grants, a collaborator neither, and outside a workspace the account’s', () => {
    expect(reportOffers({ workspace: { id: 'ws-1', owned: true } }, true)).toStrictEqual({ workspace: true, account: true })
    expect(reportOffers({ workspace: { id: 'ws-1', owned: false } }, true)).toStrictEqual({ workspace: false, account: false })
    expect(reportOffers({}, true)).toStrictEqual({ workspace: false, account: true })
  })

  it('offers no grant where the deployment lets no content be read', () => {
    expect(reportOffers({ workspace: { id: 'ws-1', owned: true } }, false)).toStrictEqual({ workspace: false, account: false })
  })
})

describe('aboutText', () => {
  it('names the workspace, then what was open in it, and nothing outside one', () => {
    expect(aboutText({ workspace: { id: 'ws-1', owned: true, title: 'Plans' }, chatId: 3, gadgetId: 7 })).toBe('Plans, its open chat, its gadget')
    expect(aboutText({ workspace: { id: 'ws-1', owned: false } })).toBe('A workspace')
    expect(aboutText({})).toBeUndefined()
  })
})
