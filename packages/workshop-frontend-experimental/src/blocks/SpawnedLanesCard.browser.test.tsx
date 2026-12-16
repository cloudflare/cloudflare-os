/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SpawnedLanesCard } from './SpawnedLanesCard'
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

const flush = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

it('renders live lane statuses and opens the selected child chat', async () => {
  const onOpenLane = vi.fn<(chatId: number, title: string) => void>()
  root.render(
    <SpawnedLanesCard
      lanes={[
        { chatId: 11, title: 'Gateway Lane', status: 'running' },
        { chatId: 12, title: 'Billing Lane', status: 'needs_approval', detail: '1 pending approval' },
        { chatId: 13, title: 'Ledger Lane', status: 'idle' },

      ]}
      onOpenLane={onOpenLane}
    />,
  )
  await flush()

  expect(container.textContent).toContain('3 lanes')
  expect(container.textContent).toContain('Needs approval')
  expect(container.textContent).toContain('1 pending approval')

  const billingBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Billing Lane'))
  expect(billingBtn).toBeDefined()
  billingBtn!.click()
  expect(onOpenLane).toHaveBeenCalledWith(12, 'Billing Lane')
})

it('renders nothing when there are no spawned lanes', async () => {
  root.render(<SpawnedLanesCard lanes={[]} onOpenLane={() => {}} />)
  await flush()
  expect(container.firstChild).toBeNull()
})
