/* eslint-disable react/react-in-jsx-scope */
// Which decisions a pending content access request offers, by who is signed in and what the
// backend says of them: Approve to a super admin alone, on any request, and, from a backend older
// than super admins, on another admin's request.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AdminContentRequest } from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '../AdminContext'
import { RequestDecision } from './RequestDecision'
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

const REQUEST: AdminContentRequest = {
  id: 'req-1', workspaceId: 'ws-1', workspaceTitle: 'Roadmap', workspaceOwner: 'margaret',
  reason: 'Their export keeps failing', requestedBy: 'grace', via: 'cli',
  requestedAt: new Date('2026-12-11T10:00:00Z'), expiresAt: new Date('2026-12-12T10:00:00Z'),
  state: 'pending',
}

// The decisions offered to `userId` on grace's request, and what the request is said to wait for.
const offered = async (userId: string, superAdmin: boolean | undefined) => {
  await act(async () => root.render(
    <RequestDecision admin={{} as AdminCapability} request={REQUEST} userId={userId} approvable
      superAdmin={superAdmin} onDecided={() => {}} />,
  ))
  return {
    buttons: [...container.querySelectorAll('button')].map((button) => button.textContent),
    text: container.textContent ?? '',
  }
}

it('offers an admin who is not a super admin no Approve, and says the request waits for one', async () => {
  expect(await offered('ada', false)).toMatchObject({ buttons: ['Deny'] })
  expect((await offered('grace', false)).buttons).toEqual(['Withdraw'])
  expect((await offered('ada', false)).text).toContain('Waiting for a super admin to approve it')
})

it('offers a super admin Approve on any request, their own included', async () => {
  expect((await offered('ada', true)).buttons).toEqual(['Approve', 'Deny'])
  expect((await offered('Grace', true)).buttons).toEqual(['Approve', 'Withdraw'])
})

it('keeps the older rule where the backend predates super admins: Approve on another admin’s request only', async () => {
  expect((await offered('ada', undefined)).buttons).toEqual(['Approve', 'Deny'])
  expect((await offered('grace', undefined)).buttons).toEqual(['Withdraw'])
})
