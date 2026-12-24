// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatFeed, OutputItem } from './chatItems'
import { useOpenNewOutputs } from './useOpenNewOutputs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const output = (id: number) => ({ kind: 'output', key: `output:${id}`, id, workpieceId: id, title: `Output ${id}`, type: 'gadget', draft: true }) as OutputItem
const feed = (pinned: OutputItem[]): Pick<ChatFeed, 'items' | 'pinned'> => ({ items: [], pinned })
const noPreview = () => undefined

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  // A wide window, which jsdom has no say on.
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** A chat that makes each of `made` in turn, a while apart, with `taken` saying what is beside it. */
const play = async (made: OutputItem[], taken?: () => boolean) => {
  const opened: number[] = []
  const onOpen = (item: OutputItem) => void opened.push(item.workpieceId)
  const Harness = ({ pinned }: { pinned: OutputItem[] }) => {
    useOpenNewOutputs(feed(pinned), onOpen, noPreview, taken)
    return null
  }
  await act(async () => root.render(<Harness pinned={[]} />))
  for (let count = 1; count <= made.length; count++) {
    await act(async () => root.render(<Harness pinned={made.slice(0, count)} />))
    await act(async () => vi.advanceTimersByTime(1000))
  }
  return opened
}

describe('useOpenNewOutputs', () => {
  it('shows what the chat makes beside it while nothing is there', async () => {
    expect(await play([output(1)])).toEqual([1])
    expect(await play([output(2)], () => false)).toEqual([2])
  })

  it('leaves what is beside the chat alone, asking only as it would open', async () => {
    const taken = vi.fn<() => boolean>(() => true)
    expect(await play([output(1)], taken)).toEqual([])
    expect(taken).toHaveBeenCalledTimes(1)
  })

  it('shows the next thing made once the pane is free again', async () => {
    let beside = true
    const opened = play([output(1), output(2)], () => {
      const was = beside
      beside = false
      return was
    })
    expect(await opened).toEqual([2])
  })
})
