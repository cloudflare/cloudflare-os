/* eslint-disable react/react-in-jsx-scope */
// The Edit agent dialog in Chromium: it sends Web access only once the user changes it, so an
// editor opened before another session turned it off can't turn it back on.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EditAgentDialog, type AgentEditSetup } from './EditAgentDialog'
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

const render = (onSave: (setup: AgentEditSetup) => Promise<void>) => act(() => root.render(
  <EditAgentDialog
    open
    onOpenChange={() => {}}
    initialName="Investigator"
    initialModelId={null}
    initialWebAccess
    models={[]}
    initialEnv={[]}
    validateEnv={() => undefined}
    onSave={onSave}
  />,
))

const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
  .find((each) => each.textContent === name)!
const webAccess = () => document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Web access"]')!

it('leaves Web access out of a save that did not change it', async () => {
  const onSave = vi.fn<(setup: AgentEditSetup) => Promise<void>>(async () => {})
  await render(onSave)

  await act(async () => button('Save changes').click())

  expect(onSave).toHaveBeenCalledWith({ displayName: 'Investigator', modelId: null, env: {} })
})

it('sends Web access once the user changes it', async () => {
  const onSave = vi.fn<(setup: AgentEditSetup) => Promise<void>>(async () => {})
  await render(onSave)

  await act(async () => webAccess().click())
  await act(async () => button('Save changes').click())

  expect(onSave).toHaveBeenCalledWith({ displayName: 'Investigator', modelId: null, env: {}, webAccess: false })
})
