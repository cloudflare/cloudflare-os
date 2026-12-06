/* eslint-disable react/react-in-jsx-scope */
// Where focus goes in Feedback's parts, in Chromium: a grant's button that a change takes away,
// and the reply box once a reply is sent.

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { FeedbackReportGrant } from '@gadgets/workshop-shared/api'
import { FeedbackGrant } from './FeedbackGrant'
import { FeedbackReplyBox } from './FeedbackReplyBox'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const button = (name: string) => [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === name)

// A grant its change is made to, as Feedback reads it again after one.
const Harness = ({ onChange }: { onChange: () => void }) => {
  const [grant, setGrant] = useState<FeedbackReportGrant>(() => ({ id: 'g-1', scope: 'workspace', expiresAt: new Date(Date.now() + 3_600_000 * 40) }))
  return (
    <FeedbackGrant grant={grant} onChange={async (change) => {
      onChange()
      if (change === 'end') setGrant((current) => ({ ...current, endedAt: new Date() }))
      return true
    }} />
  )
}

it('gives the line that says the grant ended focus once End access takes its buttons away', async () => {
  const onChange = vi.fn<() => void>()
  await act(async () => root.render(<Harness onChange={onChange} />))
  button('End access')!.focus()
  await act(async () => button('End access')!.click())

  expect(onChange).toHaveBeenCalledOnce()
  expect(button('End access')).toBeUndefined()
  expect(document.activeElement?.textContent).toContain('This workspace. Ended')
})

it('gives Renew focus back once its call answers', async () => {
  await act(async () => root.render(<Harness onChange={() => {}} />))
  button('Renew')!.focus()
  await act(async () => button('Renew')!.click())
  expect(document.activeElement).toBe(button('Renew'))
})

it('empties the reply box and gives it focus once the reply is sent', async () => {
  const onReply = vi.fn<(text: string) => Promise<boolean>>(async () => true)
  await act(async () => root.render(<FeedbackReplyBox closed={false} onReply={onReply} />))
  const field = container.querySelector('textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(field, 'It happens again.')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  button('Send reply')!.focus()
  await act(async () => button('Send reply')!.click())

  expect(onReply).toHaveBeenCalledWith('It happens again.')
  expect(field.value).toBe('')
  expect(document.activeElement).toBe(field)
})
