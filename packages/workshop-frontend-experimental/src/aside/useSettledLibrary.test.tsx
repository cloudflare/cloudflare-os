// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BesideRef } from './useAsideNavigation'
import type { ChatLibrary } from './useChatLibrary'
import { forgetSettledLibraries, useSettledLibrary, type SettledLibrary } from './useSettledLibrary'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

const libraryOf = (name: string, settled: boolean): ChatLibrary => ({
  items: [{ kind: 'file', key: name } as unknown as ChatLibrary['items'][number]],
  ofChat: new Set(),
  known: [],
  outputs: [],
  reading: false,
  problem: undefined,
  retry: undefined,
  connections: [],
  reach: new Map(),
  previews: new Set(),
  actionCards: new Set(),
  settledCapabilities: new Set(),
  settled,
})

let root: Root
let drawn: SettledLibrary
const Probe = ({ beside, library, onDrawn }: { beside: BesideRef; library: ChatLibrary; onDrawn: (drawn: SettledLibrary) => void }) => {
  onDrawn(useSettledLibrary(beside, library))
  return null
}
const show = (beside: BesideRef, library: ChatLibrary) => act(() => root.render(<Probe beside={beside} library={library} onDrawn={(next) => (drawn = next)} />))
const keyOf = () => drawn.library.items[0]?.key

beforeEach(() => {
  forgetSettledLibraries()
  vi.useFakeTimers()
  root = createRoot(document.createElement('div'))
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

it('draws nothing at first until all of it is in, and then all of it at once', () => {
  const chat = { workspaceId: 'w', chatId: 1 }
  show(chat, libraryOf('partial', false))
  expect(drawn.library.items).toEqual([])
  show(chat, libraryOf('whole', true))
  expect(keyOf()).toBe('whole')
})

it('never draws another chat’s list, keeping the list out with as many rows until its own is in', () => {
  const first = { workspaceId: 'w', chatId: 1 }
  const elsewhere = { workspaceId: 'v', chatId: 2 }
  show(first, libraryOf('first', true))
  show(elsewhere, libraryOf('elsewhere, partly', false))
  expect(drawn.library.items).toEqual([])
  expect(drawn.beside).toBe(elsewhere)
  expect(drawn.rows).toBe(1)
  show(elsewhere, libraryOf('elsewhere', true))
  expect(keyOf()).toBe('elsewhere')
})

it('draws a chat’s own list as last drawn, coming back to it, until the new is in', () => {
  const first = { workspaceId: 'w', chatId: 1 }
  const second = { workspaceId: 'w', chatId: 2 }
  show(first, libraryOf('first', true))
  show(second, libraryOf('second', true))
  show(first, libraryOf('first, partly', false))
  expect(keyOf()).toBe('first')
  expect(drawn.beside).toBe(first)
})

it('draws what there is once it has waited a moment for the rest', () => {
  const first = { workspaceId: 'w', chatId: 1 }
  const second = { workspaceId: 'w', chatId: 2 }
  show(first, libraryOf('first', true))
  show(second, libraryOf('second, partly', false))
  act(() => vi.advanceTimersByTime(1_000))
  expect(keyOf()).toBe('second, partly')
})
