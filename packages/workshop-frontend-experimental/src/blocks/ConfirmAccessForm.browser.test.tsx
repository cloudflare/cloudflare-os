/* eslint-disable react/react-in-jsx-scope */
// Choosing accounts to confirm access with, in Chromium: the menus are real ones, opened and chosen
// from with the keyboard, and where the focus is afterwards is the browser's to say.

import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { ConfirmAccessForm, type ConfirmAccessFormProps, type ConfirmAccessRow } from './ConfirmAccessForm'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(async () => {
  // Wide, where each service is a line over what is read at it.
  await page.viewport(1024, 720)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const GOOGLE = { id: 'google', name: 'Google' }
const ACCOUNTS = [{ id: 1, name: 'ada@example.com', expired: false }, { id: 2, name: 'ada@work.example.com', expired: false }]
const RESOURCES = ['Plan', 'Budget', 'Notes']

type Choosing = Pick<ConfirmAccessFormProps, 'onChoose' | 'onChooseForService'>

// The form over three documents at one service, where the viewer has two accounts, kept as whatever asks it would keep them.
const Form = ({ onChoose, onChooseForService }: Choosing) => {
  const [chosen, setChosen] = useState<Record<string, number>>({})
  const rows: ConfirmAccessRow[] = RESOURCES.map((title) => ({ key: title, title, service: GOOGLE, accounts: ACCOUNTS, chosen: chosen[title] ?? 1, ready: true }))
  return (
    <ConfirmAccessForm
      what="Q3 planning"
      rows={rows}
      onChoose={(key, id) => {
        setChosen((current) => ({ ...current, [key]: id }))
        onChoose(key, id)
      }}
      onChooseForService={(serviceId, id) => {
        setChosen(Object.fromEntries(RESOURCES.map((title) => [title, id])))
        onChooseForService(serviceId, id)
      }}
      onConfirm={() => {}}
    />
  )
}

const render = () => {
  const choosing = { onChoose: vi.fn<Choosing['onChoose']>(), onChooseForService: vi.fn<Choosing['onChooseForService']>() }
  root.render(<Form {...choosing} />)
  return choosing
}

// The buttons that say which account something is shown with, by what each is called.
const accountButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Account for"]')].map((button) => button.getAttribute('aria-label'))
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
const choice = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent === name)!

it('asks for an account once for a service, and shows everything read there with the one chosen', async () => {
  const { onChoose, onChooseForService } = render()
  await vi.waitFor(() => expect(accountButtons()).toEqual([
    'Account for Google: ada@example.com',
    'Account for Plan: ada@example.com',
    'Account for Budget: ada@example.com',
    'Account for Notes: ada@example.com',
  ]))

  await userEvent.click(button('Account for Google: ada@example.com'))
  await vi.waitFor(() => expect(choice('ada@work.example.com')).toBeDefined())
  await userEvent.click(choice('ada@work.example.com'))

  await vi.waitFor(() => expect(accountButtons()).toEqual([
    'Account for Google: ada@work.example.com',
    'Account for Plan: ada@work.example.com',
    'Account for Budget: ada@work.example.com',
    'Account for Notes: ada@work.example.com',
  ]))
  expect(onChooseForService.mock.calls).toEqual([['google', 2]])
  expect(onChoose).not.toHaveBeenCalled()
})

it('shows one resource with another account from the keyboard, the focus staying on its button, until the service is chosen for again', async () => {
  const { onChoose, onChooseForService } = render()
  await vi.waitFor(() => expect(button('Account for Budget: ada@example.com')).not.toBeNull())

  // Only a chevron, while what it is shown with is what the service's line says.
  const chevron = button('Account for Budget: ada@example.com').offsetWidth
  button('Account for Budget: ada@example.com').focus()
  await userEvent.keyboard('{Enter}')
  await vi.waitFor(() => expect(choice('ada@work.example.com')).toBeDefined())
  await userEvent.keyboard('{ArrowDown}{Enter}')

  // The service no longer has one account to name, and each resource says its own.
  await vi.waitFor(() => expect(accountButtons()).toEqual([
    'Account for Google: Multiple accounts',
    'Account for Plan: ada@example.com',
    'Account for Budget: ada@work.example.com',
    'Account for Notes: ada@example.com',
  ]))
  expect(onChoose.mock.calls).toEqual([['Budget', 2]])
  await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('Account for Budget: ada@work.example.com'))
  // Its account is named now, where only the chevron was.
  expect(button('Account for Budget: ada@work.example.com').offsetWidth).toBeGreaterThan(chevron * 2)
  expect(button('Account for Google: Multiple accounts').textContent).toBe('Multiple accounts')

  await userEvent.click(button('Account for Google: Multiple accounts'))
  await vi.waitFor(() => expect(choice('ada@example.com')).toBeDefined())
  await userEvent.click(choice('ada@example.com'))
  await vi.waitFor(() => expect(accountButtons()).toEqual([
    'Account for Google: ada@example.com',
    'Account for Plan: ada@example.com',
    'Account for Budget: ada@example.com',
    'Account for Notes: ada@example.com',
  ]))
  expect(onChooseForService.mock.calls).toEqual([['google', 1]])
})
