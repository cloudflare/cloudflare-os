// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { useLetIn, type LetIn } from './useLetIn'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const WORKSPACE = 'a'.repeat(64)
const URL_ID = '0123456789abcdefABCDEF'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
})

// The frame at `addressed`, as its route reads it, and what the hook says there.
const frame = () => {
  const seen: { letIn?: string; setLetIn?: (letIn: LetIn) => void } = {}
  const Frame = ({ addressed }: { addressed: string | undefined }) => {
    const [letIn, setLetIn] = useLetIn(addressed)
    seen.letIn = letIn
    seen.setLetIn = setLetIn
    return null
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const at = (addressed: string | undefined) => act(async () => root!.render(<Frame addressed={addressed} />))
  return { seen, at }
}

describe('useLetIn', () => {
  it('keeps the viewer let in while they stay on the workspace, from its url id on to its id', async () => {
    const { seen, at } = frame()
    await at(URL_ID)
    await act(async () => seen.setLetIn!({ urlId: URL_ID, workspaceId: WORKSPACE }))
    expect(seen.letIn).toBe(WORKSPACE)
    await at(WORKSPACE)
    expect(seen.letIn).toBe(WORKSPACE)
  })

  it('forgets it once they leave, so coming back by Back opens it by its url id again', async () => {
    const { seen, at } = frame()
    await at(WORKSPACE)
    await act(async () => seen.setLetIn!({ urlId: URL_ID, workspaceId: WORKSPACE }))
    await at(undefined)
    expect(seen.letIn).toBeUndefined()
    await at(WORKSPACE)
    expect(seen.letIn).toBeUndefined()
  })

  it('forgets it on going to another workspace', async () => {
    const { seen, at } = frame()
    await at(WORKSPACE)
    await act(async () => seen.setLetIn!({ urlId: URL_ID, workspaceId: WORKSPACE }))
    await at('b'.repeat(64))
    await at(WORKSPACE)
    expect(seen.letIn).toBeUndefined()
  })
})
