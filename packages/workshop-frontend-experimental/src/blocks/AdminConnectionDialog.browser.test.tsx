/* eslint-disable react/react-in-jsx-scope */
// The Add deployment admin dialog in Chromium: what it says the connection can read and ask for,
// with and without feedback reports.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { AdminConnectionDialog } from './AdminConnectionDialog'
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

const render = (feedbackReports: boolean) => act(() => root.render(
  <AdminConnectionDialog open onOpenChange={() => {}} onAdd={async () => {}} feedbackReports={feedbackReports} />,
))

const said = () => document.querySelector<HTMLElement>('[role="dialog"]')!.textContent

it('says the connection can ask for a write to a workspace, which a person approves', async () => {
  await render(false)

  expect(said()).toContain('settings, users, workspaces and admin audit log as you. They can also ask, as you, for a write to a workspace, which waits for a person to approve it.')
  expect(said()).not.toMatch(/read-only|Nothing can be changed|report/)
})

it('says what it reads of feedback reports and asks to write to them, where the deployment takes them', async () => {
  await render(true)

  expect(said()).toContain('admin audit log, and its feedback reports with their admins-only notes and images, as you.')
  expect(said()).toContain('They can ask to reply to a report, which waits for a person too, and to add a note, set a status or claim one, which a rule or a chat in Auto mode can approve.')
})
