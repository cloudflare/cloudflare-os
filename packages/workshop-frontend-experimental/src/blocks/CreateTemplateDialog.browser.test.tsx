/* eslint-disable react/react-in-jsx-scope */
// The dialog as the app draws it, for when it lets a template be made: only once it is known
// that none was made from the gadget already.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CreateTemplateDialog, type CreateTemplateDialogProps } from './CreateTemplateDialog'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const render = (props: Pick<CreateTemplateDialogProps, 'existing' | 'onCheckAgain' | 'onCreate'>) =>
  root.render(<CreateTemplateDialog open onOpenChange={() => {}} title="Counter" onRelease={async () => {}} onViewTemplate={() => {}} {...props} />)

// The dialog is drawn over the page, outside where it was rendered.
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) => each.textContent === name)

it('makes none while it could not check for one made already, and has the way to check again', async () => {
  const onCreate = vi.fn<CreateTemplateDialogProps['onCreate']>(async () => 'tpl-new')
  const onCheckAgain = vi.fn<() => void>()
  render({ existing: { status: 'failed', message: 'The workspace could not be reached.' }, onCheckAgain, onCreate })
  await expect.poll(() => button('Create')?.disabled).toBe(true)
  // Sent from the keyboard, as from its title, it goes nowhere either.
  document.querySelector('form')!.requestSubmit()
  button('Try again')!.click()
  expect(onCheckAgain).toHaveBeenCalledOnce()
  expect(onCreate).not.toHaveBeenCalled()

  // Read, and none: one can be made.
  render({ existing: { status: 'ready', templates: [] }, onCheckAgain, onCreate })
  await expect.poll(() => button('Create')?.disabled).toBe(false)
  button('Create')!.click()
  await expect.poll(() => onCreate.mock.calls.length).toBe(1)
})
