import { describe, expect, it } from 'vitest'
import { accessServices, serviceStanding, type ConfirmAccessIssue, type ConfirmAccessRow } from './confirmAccess'

const idle = { pending: false, onSelect: () => {} }
const GOOGLE = { id: 'google', name: 'Google' }
const SLACK = { id: 'slack', name: 'Slack' }
const PERSONAL = { id: 1, name: 'ada@example.com', expired: false }
const WORK = { id: 2, name: 'ada@work.example.com', expired: false }
const SIGNED_OUT: ConfirmAccessIssue = { kind: 'signed-out', signIn: idle }
const REFUSED: ConfirmAccessIssue = { kind: 'refused', reason: 'No access' }

const row = (key: string, more: Partial<ConfirmAccessRow> = {}): ConfirmAccessRow =>
  ({ key, title: key, service: GOOGLE, accounts: [PERSONAL, WORK], chosen: 1, ready: true, connect: idle, ...more })

describe('accessServices', () => {
  it('has each service once, in the order its first resource was given, with what is read there', () => {
    const services = accessServices([row('doc'), row('channel', { service: SLACK, accounts: [], chosen: undefined, ready: false }), row('sheet')])
    expect(services.map(({ id, name, rows }) => [id, name, rows.map(({ key }) => key)])).toEqual([
      ['google', 'Google', ['doc', 'sheet']],
      ['slack', 'Slack', ['channel']],
    ])
  })

  it('names the one account a service’s resources are all shown with', () => {
    const [google] = accessServices([row('doc'), row('sheet')])
    expect(google).toMatchObject({ chosen: 1, several: false, accounts: [PERSONAL, WORK], connect: idle })
  })

  it('says there are several once one of them is shown with another, and none is then the service’s', () => {
    const [google] = accessServices([row('doc'), row('sheet', { chosen: 2 })])
    expect(google).toMatchObject({ chosen: undefined, several: true })
  })

  it('connects for the service with what asks for all it reads there, leaving each resource its own', () => {
    const forService = { pending: false, onSelect: () => {} }
    const [google] = accessServices([row('doc', { connectService: forService }), row('sheet', { connectService: forService })])
    expect(google.connect).toBe(forService)
    // A resource's own Connect asks only for what it needs.
    expect(google.rows.map(({ connect }) => connect)).toEqual([idle, idle])
  })

  it('has neither one account nor several where there is none to choose', () => {
    const [slack] = accessServices([row('channel', { service: SLACK, accounts: [], chosen: undefined, ready: false })])
    expect(slack).toMatchObject({ chosen: undefined, several: false, accounts: [] })
  })

  it('says once for the service what is wrong with the one account, wherever among its resources that is said', () => {
    const [google] = accessServices([row('doc'), row('sheet', { ready: false, issue: SIGNED_OUT })])
    expect(google!.issue).toBe(SIGNED_OUT)
  })

  it('leaves what one resource was refused for to that resource', () => {
    const [google] = accessServices([row('doc', { ready: false, issue: REFUSED }), row('sheet')])
    expect(google!.issue).toBeUndefined()
    expect(google!.rows[0]!.issue).toBe(REFUSED)
  })

  it('says nothing of the service’s account while its resources are shown with several', () => {
    const [google] = accessServices([row('doc', { chosen: 2, ready: false, issue: SIGNED_OUT }), row('sheet')])
    expect(google!.issue).toBeUndefined()
  })

  it('marks a service allPrivate when every row is ownerOnly, and ignores ownerOnly rows for mixed services', () => {
    const [privateOnly] = accessServices([row('gmail', { ownerOnly: true, ready: false, connect: undefined })])
    expect(privateOnly).toMatchObject({ allPrivate: true, chosen: undefined, several: false, connect: undefined })

    const [mixed] = accessServices([
      row('gmail', { ownerOnly: true, chosen: undefined, ready: false, connect: undefined }),
      row('sheet', { chosen: 1 }),
    ])
    expect(mixed).toMatchObject({ allPrivate: false, chosen: 1, several: false, connect: idle })
  })
})

// Where the one service the resources are read at comes among others.
const standing = (...rows: ConfirmAccessRow[]) => serviceStanding(accessServices(rows)[0]!)

describe('serviceStanding', () => {
  it('puts a service with no account or an ownerOnly row first, then one whose account will not do, then the rest', () => {
    const none = standing(row('channel', { accounts: [], chosen: undefined, ready: false }))
    const priv = standing(row('gmail', { ownerOnly: true, ready: false }))
    const hurt = standing(row('doc'), row('sheet', { ready: false, issue: REFUSED }))
    const fine = standing(row('doc'), row('sheet'))
    expect([none, priv, hurt, fine]).toEqual([0, 0, 1, 2])
  })
})
