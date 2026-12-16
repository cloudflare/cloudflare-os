import { describe, expect, it, vi } from 'vitest'
import type { AiChatAuthorInfo, PreflightConnectResult } from '@gadgets/workshop-shared/api'
import { connectNotice, preflightConnect } from '@gadgets/workshop-shared/connect-preflight'

const profile = (id: string, name: string): AiChatAuthorInfo => ({ type: 'user', id, name })

describe('connectAccessWarning', () => {
  it('returns undefined for non-ownerOnly resources with no blocked collaborators, and warns for solo ownerOnly', () => {
    expect(connectNotice({ ownerOnly: false, blocked: [], unknown: [] }, 'ada')).toBeUndefined()
    expect(connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Others won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, 'ada', { gadget: true })).toEqual({
      title: 'This locks down live use of this gadget',
      description: 'This resource is private to one account. Others won’t be able to use this gadget live.',
    })
  })

  it('formats 1, 2, 3+ blocked collaborators on ownerOnly resources and labels an affected viewer as You', () => {
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob')], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob')], unknown: [] }, 'bob')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. You won’t be able to open this workspace.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan')], unknown: [] }, 'ada', { gadget: true })).toEqual({
      title: 'This locks down live use of this gadget',
      description: 'This resource is private to one account. Bob and Ryan won’t be able to use this gadget live.',
    })
    expect(connectNotice({ ownerOnly: true, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan'), profile('carol', 'Carol')], unknown: [] }, 'ada')).toEqual({
      title: 'This locks down the workspace',
      description: 'This resource is private to one account. Bob, Ryan and 1 other won’t be able to open this workspace.',
    })
  })

  it('formats shareable resource denials with resource noun and Share in <service> action', () => {
    const shareUrl = 'https://docs.google.com/spreadsheets/d/1'
    expect(connectNotice(
      { ownerOnly: false, blocked: [profile('bob', 'Bob'), profile('ryan', 'Ryan')], unknown: [], shareUrl },
      'ada',
      { serviceName: 'Google', resourceKind: 'Google Sheet' },
    )).toEqual({
      title: 'Bob and Ryan can’t open this sheet',
      description: 'They won’t be able to open this workspace until it’s shared.',
      action: { label: 'Share in Google', url: shareUrl },
    })
  })

  it('delegates directly to overseer.preflightConnect()', async () => {
    const expected: PreflightConnectResult = { ownerOnly: false, blocked: [profile('bob', 'Bob')], unknown: [], shareUrl: 'https://docs.google.com/document/d/1' }
    const rpc = vi.fn<() => Promise<PreflightConnectResult>>(async () => expected)
    const open = () => ({ preflightConnect: rpc }) as unknown as ReturnType<Parameters<typeof preflightConnect>[0]>
    const opts = { gadgetId: 7, resource: { accountId: 1, resourceUrl: 'https://docs.google.com/document/d/1' } }
    expect(await preflightConnect(open, opts)).toEqual(expected)
    expect(rpc).toHaveBeenCalledWith(opts)
  })
})
