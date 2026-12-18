// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, Overseer } from '@gadgets/workshop-shared/api'
import { makeTestRoot } from '../../action-test-harness'
import type { ConnectionPreview } from '../connection-preview/connectionPreview'
import type { RailGatekeeper } from './gatekeeperUnion'
import GatekeepersCard from './GatekeepersCard'

const listed = vi.hoisted(() => ({ gatekeepers: null as RailGatekeeper[] | null }))
vi.mock('./useGatekeepers', () => ({ useGatekeepers: () => listed.gatekeepers }))
vi.mock('../../useVendorBranding', () => ({ useVendorBranding: () => new Map() }))

const gatekeeper = (id: number, title: string): RailGatekeeper => ({
  id, title, vendorId: 'google', kind: 'gatekeeper',
  bindings: [{ name: 'DOC', gadgetId: 1, gadgetTitle: 'Notes', pending: false }],
})

const DOC = gatekeeper(7, 'Trip plan')
const SHEET = gatekeeper(8, 'Budget')
const DOC_VIEW: ConnectionPreview = { gatekeeperId: 7, title: 'Trip plan' }
const FILE: ConnectionPreview = { gatekeeperId: 8, item: 'file-1', title: 'March.xlsx', connectionTitle: 'Budget' }
// Changes to a gatekeeper no visible gadget binds: one to the whole of it, one to an item of another.
const LOOSE_VIEW: ConnectionPreview = { gatekeeperId: 9, title: 'Draft memo', iconUrl: 'data:,doc' }
const LOOSE_FILE: ConnectionPreview = { gatekeeperId: 10, item: 'a', title: 'a.txt', connectionTitle: 'Shared folder' }

const view = makeTestRoot()
beforeEach(() => localStorage.clear())
afterEach(() => view.cleanup())

const render = async (waiting: ConnectionPreview[], currentView: string | null = null) => {
  const opened: string[] = []
  const openedViews: ConnectionPreview[] = []
  await view.render(
    <GatekeepersCard
      overseer={{} as RpcStub<Overseer>}
      authenticatedApi={{} as RpcStub<AuthenticatedApi>}
      gadgets={[]}
      chatId={3}
      isWorkpiece={() => false}
      version=""
      waiting={waiting}
      currentView={currentView}
      onOpen={picked => opened.push(picked.title)}
      onOpenView={preview => openedViews.push(preview)}
    />,
  )
  return { opened, openedViews }
}
const rows = () => [...document.querySelectorAll('section button[title]')]
const rowTitles = () => rows().map(each => each.querySelector('.truncate')!.textContent)
const row = (title: string) => rows().find(each => each.querySelector('.truncate')!.textContent === title) as HTMLButtonElement
const waitingMark = (title: string) => row(title).querySelector('[aria-label="Changes waiting"]')
const click = (element: HTMLElement) => act(async () => element.click())

it('marks a listed gatekeeper with changes waiting, and its row opens the view they show in', async () => {
  listed.gatekeepers = [SHEET, DOC]
  const { opened, openedViews } = await render([DOC_VIEW])

  expect(rowTitles()).toEqual(['Budget', 'Trip plan'])
  expect(waitingMark('Trip plan')).not.toBeNull()
  expect(waitingMark('Budget')).toBeNull()
  await click(row('Trip plan'))
  expect(openedViews).toEqual([DOC_VIEW])
  // A gatekeeper with nothing waiting opens as before.
  await click(row('Budget'))
  expect(opened).toEqual(['Budget'])
})

it('lists an item with changes waiting under its gatekeeper', async () => {
  listed.gatekeepers = [SHEET, DOC]
  const { openedViews } = await render([FILE], '8 file-1')

  expect(rowTitles()).toEqual(['Budget', 'March.xlsx', 'Trip plan'])
  expect(waitingMark('March.xlsx')).not.toBeNull()
  // The item is what the pane shows, not its gatekeeper as a whole.
  expect(row('March.xlsx').getAttribute('aria-current')).toBe('true')
  expect(row('Budget').getAttribute('aria-current')).toBeNull()
  await click(row('March.xlsx'))
  expect(openedViews).toEqual([FILE])
})

it('lists what waits on a gatekeeper no visible gadget binds, even before the bindings are read', async () => {
  listed.gatekeepers = null
  const { openedViews } = await render([LOOSE_VIEW, LOOSE_FILE])

  expect(rowTitles()).toEqual(['Draft memo', 'a.txt'])
  // An item standing alone names its gatekeeper.
  expect(row('a.txt').textContent).toContain('Shared folder')
  await click(row('Draft memo'))
  expect(openedViews).toEqual([LOOSE_VIEW])
})

it('keeps what waits shown while the card is collapsed', async () => {
  listed.gatekeepers = [SHEET, DOC]
  await render([DOC_VIEW])
  await click(document.querySelector<HTMLButtonElement>('section button[aria-expanded]')!)

  expect(rowTitles()).toEqual(['Trip plan'])
})

it('is not drawn with no gatekeeper and nothing waiting', async () => {
  listed.gatekeepers = []
  await render([])
  expect(document.querySelector('section')).toBeNull()
})
