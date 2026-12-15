/* eslint-disable react/react-in-jsx-scope */
// The audit log's announcements, in Chromium: a live region is announced only when text changes
// inside one already in the page.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AdminCapability } from '../AdminContext'
import { AuditLog } from './AuditLog'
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

it('keeps an empty status region in the page before any decision', async () => {
  const admin = {
    listAdminAudit: async () => ({ records: [] }),
    listContentAccessRequests: async () => [],
  } as unknown as AdminCapability
  root.render(
    <AuditLog admin={admin} userId="ada" contentLevel superAdmin onDecided={() => {}} filter={{}}
      onFilterChange={() => {}} admins={[]} reloads={0} restarts={0} />,
  )
  await vi.waitFor(() => {
    expect(container.childElementCount).toBeGreaterThan(0)
    expect(container.textContent).not.toContain('Loading the audit log')
  })
  expect([...container.querySelectorAll('[role="status"]')].map((status) => status.textContent))
    .toEqual([''])
  expect(container.querySelector('[role="alert"]')).toBeNull()
})
