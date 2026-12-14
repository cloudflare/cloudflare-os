// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { afterEach, expect, it } from 'vitest'
import type { WorkpieceId } from '@gadgets/workshop-shared/api'
import { entry, makeOverseer, makeTestRoot } from '../../action-test-harness'
import { useDiscardedConnectionPreview } from './useDiscardedConnectionPreview'

const view = makeTestRoot()
afterEach(() => view.cleanup())

const mount = async () => {
  const server = makeOverseer()
  const discarded: WorkpieceId[] = []
  const Probe = () => {
    useDiscardedConnectionPreview(server.overseer, id => discarded.push(id))
    return null
  }
  await view.render(<Probe />)
  return { server, discarded }
}

it('says nothing of reads or changes queued, which open no preview by themselves', async () => {
  const { server, discarded } = await mount()

  await server.emit(entry(1, { gatekeeperId: 7, type: 'observation', state: 'approved' }))
  await server.emit(entry(2, { gatekeeperId: 7 }))
  await server.emit(entry(3, { gatekeeperId: 7, creation: true }))
  // A change discarded leaves its connection, and its preview, where they were.
  await server.emit(entry(2, { gatekeeperId: 7, state: 'rejected' }))

  expect(discarded).toEqual([])
})

it('says a draft whose creation is discarded is gone', async () => {
  const { server, discarded } = await mount()

  await server.emit(entry(3, { gatekeeperId: 7, creation: true }))
  await server.emit(entry(3, { gatekeeperId: 7, creation: true, state: 'rejected' }))

  expect(discarded).toEqual([7])
})
