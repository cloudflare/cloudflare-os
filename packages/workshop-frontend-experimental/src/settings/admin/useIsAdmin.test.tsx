// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useIsAdmin } from './useIsAdmin'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
testGlobal.IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
})

// A connection that says whether the user is an admin once the test lets it.
const connection = () => {
  let answer!: (admin: boolean) => void
  const said = new Promise<boolean>((resolve) => { answer = resolve })
  return { session: { api: { amIAdmin: () => said }, reconnecting: false } as unknown as ApiSession, answer }
}

it('goes on saying what the last connection said across a reconnect, though another asker had the answer first', async () => {
  const seen: (boolean | undefined)[] = []
  // The sidebar's asking, and then the page's, which opens after the first was answered.
  const Sidebar = () => {
    useIsAdmin()
    return null
  }
  const Page = () => {
    seen.push(useIsAdmin())
    return null
  }
  const first = connection()
  root = createRoot(document.createElement('div'))
  await act(async () => root!.render(<ApiContext value={first.session}><Sidebar /></ApiContext>))
  await act(async () => first.answer(true))
  await act(async () => root!.render(<ApiContext value={first.session}><Sidebar /><Page /></ApiContext>))
  expect(seen.at(-1)).toBe(true)

  // The connection is made again, and its answer is not in yet.
  const second = connection()
  await act(async () => root!.render(<ApiContext value={second.session}><Sidebar /><Page /></ApiContext>))
  expect(seen.at(-1)).toBe(true)
  await act(async () => second.answer(false))
  expect(seen.at(-1)).toBe(false)
})
