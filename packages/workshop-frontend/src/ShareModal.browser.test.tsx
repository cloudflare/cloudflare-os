/* eslint-disable react/react-in-jsx-scope */

// The share dialog in Chromium, with the app's styles: whether a popup paints above the dialog is
// a matter of real stacking, which jsdom does not model.

import { useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import { TooltipProvider, Toasty } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import type {
  AiChatAuthorInfo, AiChatMetadata, AuthenticatedApi, CollaboratorInfo, ObserverBindingNeed, Overseer,
  PreflightShareResult, ShareLinkInfo,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import ShareModal, { type ShareTarget } from './ShareModal'
import './styles.css'

const OWNER: AiChatAuthorInfo = { type: 'user', id: 'dan@cloudflare.com', name: 'Dan' }

// What a link to every gadget became once frozen to the gadgets its workspace then held.
const FROZEN_LINK: ShareLinkInfo = {
  linkId: 'link-frozen', note: 'Old link', created: new Date(), createdBy: OWNER, role: 'use',
  gadgets: [{ id: 0, title: 'Packing list' }, { id: 1, title: 'Budget tracker' }],
}

const BEA = {
  profile: { type: 'user', id: 'bea@cloudflare.com', name: 'Bea' },
  addedBy: [{ type: 'user', sharer: OWNER.id, created: new Date(), role: 'build' }],
  access: { role: 'build' },
} satisfies CollaboratorInfo

const CRM_REQUIREMENT: ObserverBindingNeed = {
  gatekeeperId: 8, vendorId: 'salesforce', resourceTitle: 'Pipeline dashboard',
}
const AMBIENT_CRM_REQUIREMENT: ObserverBindingNeed = { ...CRM_REQUIREMENT, ambient: true }

const DOC_REQUIREMENT: ObserverBindingNeed = {
  gatekeeperId: 7, vendorId: 'google', resourceTitle: 'Q3 planning',
}

let root: Root | undefined
let container: HTMLElement | undefined
let previousViewport: { width: number, height: number } | undefined

const countButton = (count = 2) => page.getByRole('button', { name: new RegExp(`^${count} gadgets`) })
// Every test works on the dialog's Advanced page, where links other than the viewer's default
// link live, so the dialog is named for it.
const dialog = () => page.getByRole('dialog', { name: 'Advanced' })
const openAdvanced = () => userEvent.click(page.getByRole('button', { name: 'Advanced settings', exact: true }))

// Importing Playwright's CDP augmentation would add Node globals to the browser TS project.
const sendCdp = async (method: string, params: object) => {
  const session = cdp()
  if (!('send' in session) || typeof session.send !== 'function') {
    throw new Error('Native touch coverage requires Chromium CDP.')
  }
  await session.send(method, params)
}

afterEach(async () => {
  root?.unmount()
  container?.remove()
  await sendCdp('Emulation.setTouchEmulationEnabled', { enabled: false })
  if (previousViewport) {
    await page.viewport(previousViewport.width, previousViewport.height)
    previousViewport = undefined
  }
})

type ChatUsing = Pick<AiChatMetadata, 'id' | 'title'>
const chat = (id: number, title: string): ChatUsing => ({ id, title })

const renderModal = (
  link = FROZEN_LINK, initiallyOpen = true, metadata = {}, requirements: ObserverBindingNeed[] = [],
  {
    target = { kind: 'workspace' }, snapshot, remove = async () => {}, listChatsUsing = async () => [],
    deleteChat = async () => {}, listObserverRequirements = async () => requirements,
    preflightShare,
  }: {
    target?: ShareTarget
    snapshot?: object
    remove?: () => Promise<void>
    listChatsUsing?: () => Promise<ChatUsing[]>
    deleteChat?: (chatId: number) => Promise<void>
    listObserverRequirements?: () => Promise<ObserverBindingNeed[]>
    preflightShare?: (emails: string[]) => Promise<PreflightShareResult>
  } = {},
) => {
  const overseer = {
    listCollaborators: async () => [BEA],
    listShareLinks: async () => [link],
    listObserverRequirements,
    ...(preflightShare ? { preflightShare } : {}),
    // The snapshot page's preview, left taking its snapshot unless the test gives one.
    getGadgetSnapshot: () => Object.assign(
      snapshot ? Promise.resolve(snapshot) : Promise.withResolvers<never>().promise,
      { [Symbol.dispose]: () => {} }),
    getGatekeeperById: (id: number) => ({ getId: async () => id, listChatsUsing, remove, [Symbol.dispose]() {} }),
    deleteChat,
  } as unknown as RpcStub<Overseer>
  const Harness = () => {
    const [open, setOpen] = useState(initiallyOpen)
    return <>
      <button type="button" onClick={() => setOpen(true)}>Open sharing</button>
      <ShareModal
        open={open}
        onClose={() => setOpen(false)}
        overseer={overseer}
        metadata={{ id: 'trip-planner', title: 'Trip planner', ...metadata } as WorkspaceMetadata}
        target={target}
        currentUser={OWNER}
        authenticatedApi={{ getAvatar: async () => null } as unknown as RpcStub<AuthenticatedApi>}
      />
    </>
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  flushSync(() => root!.render(
    <TooltipProvider><Toasty><Harness /></Toasty></TooltipProvider>,
  ))
}

// Assistive technology must reach a menu the way a pointer does: by role and name, painted on top.
const expectReachableMenuItem = async (role: 'menuitem' | 'menuitemradio', name: string) => {
  const item = page.getByRole(role, { name })
  await expect.element(item).toBeVisible()
  await expect.poll(() => isOnTop(item.element())).toBe(true)
  await userEvent.keyboard('{Escape}')
  await expect.element(item).not.toBeInTheDocument()
}

it('keeps the protected-resources pill readable in a narrow viewport', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(320, 640)
  renderModal(FROZEN_LINK, true, {}, [CRM_REQUIREMENT])
  const pill = page.getByRole('button', { name: /Protected resources/ })
  await expect.element(pill).toBeVisible()

  const label = page.getByText('Protected resources', { exact: true }).element() as HTMLElement
  expect(label.clientWidth).toBeGreaterThan(0)
  expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth)
  for (const icon of pill.element().querySelectorAll('svg')) {
    expect(icon.getBoundingClientRect().width).toBeGreaterThanOrEqual(12)
  }
  // The footer reflows rather than pushing anything out of the dialog.
  const dialogBox = page.getByRole('dialog').element().getBoundingClientRect()
  for (const control of [pill, page.getByRole('button', { name: 'Copy link' })]) {
    const box = control.element().getBoundingClientRect()
    expect(box.left).toBeGreaterThanOrEqual(dialogBox.left)
    expect(box.right).toBeLessThanOrEqual(dialogBox.right)
  }
})

it('moves focus into a dialog page and back to the button that opened it', async () => {
  renderModal(FROZEN_LINK, true, {}, [CRM_REQUIREMENT])
  const back = page.getByRole('button', { name: 'Back to sharing' })
  for (const name of ['Advanced settings', /Protected resources/]) {
    const opener = page.getByRole('button', { name })
    await expect.element(opener).toBeVisible()
    ;(opener.element() as HTMLElement).focus()
    await userEvent.keyboard('{Enter}')
    await expect.element(back).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    await expect.element(opener).toHaveFocus()
  }
})

it('moves focus into the snapshot page and back to its card', async () => {
  const viewLink: ShareLinkInfo = {
    linkId: 'link-view', created: new Date(), createdBy: OWNER, role: 'use', gadgetId: 0, mode: 'view',
  }
  renderModal(viewLink, true, {}, [], { target: { kind: 'gadget', gadgetId: 0, title: 'Packing list' } })
  const card = page.getByRole('button', { name: /Viewers can see a snapshot/ })
  await expect.element(card).toBeVisible()
  ;(card.element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(page.getByRole('button', { name: 'Back to sharing' })).toHaveFocus()
  await userEvent.keyboard('{Enter}')
  await expect.element(card).toHaveFocus()
})

it('covers the window with the full-screen preview, keeps focus inside it, and puts the dialog back', async () => {
  const viewLink: ShareLinkInfo = {
    linkId: 'link-view', created: new Date(), createdBy: OWNER, role: 'use', gadgetId: 0, mode: 'view',
  }
  // A snapshot with no UI, so the preview holds no frame to tab into.
  const snapshot: object = {
    dup: () => snapshot,
    getUiBundle: async () => null,
    getExportFormats: async () => [],
    [Symbol.dispose]: () => {},
  }
  // A desktop window, where the dialog is centred by a translate that would confine the overlay.
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(1280, 800)
  renderModal(viewLink, true, {}, [], { target: { kind: 'gadget', gadgetId: 0, title: 'Packing list' }, snapshot })
  await userEvent.click(page.getByRole('button', { name: /Viewers can see a snapshot/ }))
  await userEvent.click(page.getByRole('button', { name: 'Enter full screen' }))
  const overlay = page.getByRole('dialog', { name: 'Snapshot full screen' })
  await expect.element(overlay).toHaveFocus()
  const box = overlay.element().getBoundingClientRect()
  expect([box.left, box.top, box.width, box.height]).toEqual([0, 0, 1280, 800])

  for (let i = 0; i < 4; i++) {
    await userEvent.keyboard('{Tab}')
    expect(overlay.element().contains(document.activeElement)).toBe(true)
  }
  await userEvent.click(page.getByRole('button', { name: 'Exit full screen' }))
  await expect.element(page.getByRole('button', { name: 'Enter full screen' })).toHaveFocus()
  await expect.element(page.getByRole('button', { name: 'Ask agent to fix' })).toBeVisible()
  const dialogBox = page.getByRole('dialog', { name: 'Snapshot' }).element().getBoundingClientRect()
  expect(dialogBox.left + dialogBox.width / 2).toBe(640)
})

const confirmPanel = (title: string) => page.getByRole('group', { name: `Delete ${title}?` })
const confirmButton = (title: string) => confirmPanel(title).getByRole('button', { name: 'Delete', exact: true })

const openResources = async () => {
  const pill = page.getByRole('button', { name: /Protected resources/ })
  await expect.element(pill).toBeVisible()
  ;(pill.element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
}
const pressDelete = async (title: string) => {
  const button = page.getByRole('button', { name: `Delete ${title} from workspace` })
  await expect.element(button).toBeVisible()
  ;(button.element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(confirmButton(title)).toBeEnabled()
}

it('confirms a deletion in its row and hands focus on through the list', async () => {
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT, CRM_REQUIREMENT])
  await openResources()
  const deleteDoc = page.getByRole('button', { name: 'Delete Q3 planning from workspace' })

  // The row expands in place: no second dialog opens over the sharing one.
  await pressDelete('Q3 planning')
  await expect.element(confirmPanel('Q3 planning')).toHaveAccessibleDescription(/Gadgets and agents will no longer be able to read data from this resource\.$/)
  await expect.element(deleteDoc).toHaveAttribute('aria-expanded', 'true')
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)

  // Cancel and Escape collapse it, returning focus to the row's control and keeping the dialog.
  await userEvent.click(confirmPanel('Q3 planning').getByRole('button', { name: 'Cancel' }))
  await expect.element(confirmPanel('Q3 planning')).not.toBeInTheDocument()
  await expect.element(deleteDoc).toHaveFocus()
  await pressDelete('Q3 planning')
  ;(confirmPanel('Q3 planning').getByRole('button', { name: 'Cancel' }).element() as HTMLElement).focus()
  await userEvent.keyboard('{Escape}')
  await expect.element(confirmPanel('Q3 planning')).not.toBeInTheDocument()
  await expect.element(deleteDoc).toHaveFocus()
  await expect.element(page.getByRole('heading', { name: 'Protected resources' })).toBeVisible()

  // Deleting hands focus to the next row, and deleting the last row to the people field.
  await pressDelete('Q3 planning')
  await userEvent.click(confirmButton('Q3 planning'))
  await expect.element(deleteDoc).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Delete Pipeline dashboard from workspace' })).toHaveFocus()
  await pressDelete('Pipeline dashboard')
  await userEvent.click(confirmButton('Pipeline dashboard'))
  await expect.element(page.getByRole('searchbox')).toHaveFocus()
})

it('requires confirmation again when another chat read through the connection meanwhile', async () => {
  let chats = [chat(10, 'Quarterly review')]
  let refused = false
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT], {
    listChatsUsing: async () => chats,
    deleteChat: async chatId => { chats = chats.filter(({ id }) => id !== chatId) },
    // As the server: the connection is kept while a chat that read through it remains.
    remove: async () => {
      if (chats.length > 0) {
        refused = true
        throw new Error('The chats using this connection changed.')
      }
    },
  })
  await openResources()
  await pressDelete('Q3 planning')
  await expect.element(confirmPanel('Q3 planning').getByRole('list', { name: /also delete these chats/ }))
    .toHaveTextContent('Quarterly review')
  chats = [...chats, chat(11, 'New research')]
  await userEvent.click(confirmButton('Q3 planning'))
  await expect.element(page.getByText('The chats using this connection changed.')).toBeVisible()
  await expect.element(confirmPanel('Q3 planning').getByText('New research')).toBeVisible()
  expect(refused).toBe(true)
  await userEvent.click(confirmButton('Q3 planning'))
  await expect.element(page.getByText('Connection and listed chats deleted.')).toBeVisible()
})

it('keeps the connection and refreshes the confirmation when a chat deletion fails', async () => {
  let chats = [chat(10, 'Quarterly review'), chat(11, 'New research')]
  let removals = 0
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT], {
    listChatsUsing: async () => chats,
    deleteChat: async chatId => {
      if (chatId === 11) throw new Error('The hook could not be disabled.')
      chats = chats.filter(({ id }) => id !== chatId)
    },
    remove: async () => { removals++ },
  })
  await openResources()
  await pressDelete('Q3 planning')
  await userEvent.click(confirmButton('Q3 planning'))
  await expect.element(page.getByText('Connection kept because one chat could not be deleted.')).toBeVisible()
  await expect.element(confirmPanel('Q3 planning').getByText('New research')).toBeVisible()
  await expect.element(confirmPanel('Q3 planning').getByText('Quarterly review')).not.toBeInTheDocument()
  await expect.element(confirmButton('Q3 planning')).toBeEnabled()
  expect(removals).toBe(0)
})

it('waits for the chat list before deleting, and keeps both actions in view of a long one', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(320, 640)
  const reply = Promise.withResolvers<ChatUsing[]>()
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT], { listChatsUsing: () => reply.promise })
  await openResources()
  ;(page.getByRole('button', { name: 'Delete Q3 planning from workspace' }).element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  const cancel = confirmPanel('Q3 planning').getByRole('button', { name: 'Cancel' })
  const confirm = confirmButton('Q3 planning')
  await expect.element(confirm).toBeDisabled()
  await expect.element(cancel).toBeEnabled()

  reply.resolve(Array.from({ length: 80 }, (_, id) => chat(id, `Planning chat ${id}`)))
  await expect.element(confirm).toBeEnabled()
  await expect.poll(() => isOnTop(confirm.element()) && isOnTop(cancel.element())).toBe(true)

  const last = page.getByText('Planning chat 79', { exact: true })
  const scrollList = last.element().closest('ul')!
  expect(isOnTop(last.element())).toBe(false)
  scrollList.scrollTop = scrollList.scrollHeight
  await expect.poll(() => isOnTop(last.element())).toBe(true)
  expect(isOnTop(confirm.element()) && isOnTop(cancel.element())).toBe(true)
})

it('holds the confirmation open while a deletion is in flight', async () => {
  const removal = Promise.withResolvers<void>()
  let removals = 0
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT, CRM_REQUIREMENT], { remove: () => {
    removals++
    return removal.promise
  } })
  await openResources()
  await pressDelete('Q3 planning')
  await userEvent.click(confirmButton('Q3 planning'))
  await expect.element(confirmPanel('Q3 planning').getByRole('button', { name: 'Deleting...' })).toBeDisabled()
  await expect.element(page.getByRole('button', { name: 'Delete Pipeline dashboard from workspace' })).toBeDisabled()
  // Neither the row nor the sharing dialog closes underneath the deletion.
  await userEvent.keyboard('{Escape}')
  await expect.element(confirmPanel('Q3 planning')).toBeVisible()
  await expect.element(page.getByRole('heading', { name: 'Protected resources' })).toBeVisible()
  removal.resolve()

  await expect.element(page.getByText('Connection deleted.')).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Delete Pipeline dashboard from workspace' })).toHaveFocus()
  expect(removals).toBe(1)
})

it('leaves focus where the user moved it while a deletion was in flight', async () => {
  const removal = Promise.withResolvers<void>()
  renderModal(FROZEN_LINK, true, {}, [DOC_REQUIREMENT, CRM_REQUIREMENT], { remove: () => removal.promise })
  await openResources()
  await pressDelete('Q3 planning')
  await userEvent.click(confirmButton('Q3 planning'))
  const close = page.getByRole('button', { name: 'Close' })
  ;(close.element() as HTMLElement).focus()
  removal.resolve()

  await expect.element(page.getByText('Connection deleted.')).toBeVisible()
  await expect.element(close).toHaveFocus()
})

it('keeps an in-flight deletion in its row when refreshing the resources fails', async () => {
  const removal = Promise.withResolvers<void>()
  let refreshes = 0
  renderModal(FROZEN_LINK, true, {}, [], {
    remove: () => removal.promise,
    listObserverRequirements: async () => {
      if (refreshes++ > 0) throw new Error('offline')
      return [DOC_REQUIREMENT, CRM_REQUIREMENT]
    },
  })
  await openResources()
  await pressDelete('Q3 planning')
  await userEvent.click(confirmButton('Q3 planning'))
  window.dispatchEvent(new Event('focus'))
  await expect.element(page.getByText('Couldn’t check which resources recipients will be asked to verify.')).toBeVisible()
  // The other rows give way to the notice; the deleting one stays, busy.
  await expect.element(page.getByRole('button', { name: 'Delete Pipeline dashboard from workspace' })).not.toBeInTheDocument()
  await expect.element(confirmPanel('Q3 planning').getByRole('button', { name: 'Deleting...' })).toBeDisabled()
  // The row keeps the focus it had: remounting it would drop focus to the page.
  await expect.element(confirmPanel('Q3 planning')).toHaveFocus()

  removal.resolve()
  await expect.element(page.getByText('Connection deleted.')).toBeVisible()
  await expect.element(confirmPanel('Q3 planning')).not.toBeInTheDocument()
})

it('moves focus to Back to sharing when Cancel collapses the only row a failed refresh left', async () => {
  let refreshes = 0
  renderModal(FROZEN_LINK, true, {}, [], {
    listObserverRequirements: async () => {
      if (refreshes++ > 0) throw new Error('offline')
      return [DOC_REQUIREMENT, CRM_REQUIREMENT]
    },
  })
  await openResources()
  await pressDelete('Q3 planning')
  window.dispatchEvent(new Event('focus'))
  await expect.element(page.getByText('Couldn’t check which resources recipients will be asked to verify.')).toBeVisible()

  ;(confirmPanel('Q3 planning').getByRole('button', { name: 'Cancel' }).element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(confirmPanel('Q3 planning')).not.toBeInTheDocument()
  await expect.element(page.getByRole('button', { name: 'Back to sharing' })).toHaveFocus()
})

it('keeps the row the user moved to in view when the chat lookup of another finishes', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(320, 640)
  const reply = Promise.withResolvers<ChatUsing[]>()
  const requirements = Array.from({ length: 20 }, (_, i): ObserverBindingNeed => ({
    gatekeeperId: 100 + i, vendorId: 'google', resourceTitle: `Planning doc ${i}`,
  }))
  renderModal(FROZEN_LINK, true, {}, requirements, { listChatsUsing: () => reply.promise })
  await openResources()
  const first = page.getByRole('button', { name: 'Delete Planning doc 0 from workspace' })
  await expect.element(first).toBeVisible()
  ;(first.element() as HTMLElement).focus()
  await userEvent.keyboard('{Enter}')
  await expect.element(confirmPanel('Planning doc 0')).toBeInTheDocument()

  const last = page.getByRole('button', { name: 'Delete Planning doc 19 from workspace' })
  ;(last.element() as HTMLElement).focus()
  await expect.poll(() => isOnTop(last.element())).toBe(true)
  reply.resolve([chat(10, 'Quarterly review')])
  await expect.element(confirmButton('Planning doc 0')).toBeEnabled()
  expect(isOnTop(last.element())).toBe(true)
  await expect.element(last).toHaveFocus()
})

it('stays on the sharing view when a refresh lists a connection after the last was deleted', async () => {
  const requirements = [CRM_REQUIREMENT]
  renderModal(FROZEN_LINK, true, {}, requirements)
  const pill = page.getByRole('button', { name: /Protected resources/ })
  await openResources()
  await pressDelete('Pipeline dashboard')
  await userEvent.click(confirmButton('Pipeline dashboard'))
  const people = page.getByRole('searchbox')
  await expect.element(people).toHaveFocus()
  await userEvent.keyboard('be')

  // Another view of the workspace adds a connection, which the next focus refresh lists.
  requirements.splice(0, 1, DOC_REQUIREMENT)
  window.dispatchEvent(new Event('focus'))

  await expect.element(pill).toBeVisible()
  await expect.element(people).toBeVisible()
  await expect.element(people).toHaveFocus()
  await expect.element(people).toHaveValue('be')
})

it.each(['click', 'touch'] as const)('shows why an ambient connection can’t be deleted on %s', async (method) => {
  renderModal(FROZEN_LINK, true, {}, [AMBIENT_CRM_REQUIREMENT])
  const pill = page.getByRole('button', { name: /Protected resources/ })
  await expect.element(pill).toBeVisible()
  await userEvent.click(pill)
  const ambient = page.getByRole('button', { name: 'Pipeline dashboard can’t be deleted' })
  await expect.element(ambient).toBeVisible()
  await userEvent.hover(page.getByRole('heading', { name: 'Protected resources' }))
  const activate = (element: Element) => method === 'touch' ? touch(element) : userEvent.click(element)

  await activate(ambient.element())
  const status = page.getByText('Always included')
  await expect.element(status).toBeVisible()
  await expect.poll(() => isOnTop(status.element())).toBe(true)
  await expect.element(ambient).toHaveAccessibleDescription('Always included')
  await activate(ambient.element())
  await expect.element(status).not.toBeInTheDocument()
})

const isOnTop = (element: Element) => {
  const box = element.getBoundingClientRect()
  return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
}

// CDP supplies native touch input; mouse clicks would also hover the trigger and could hide a
// touch-only failure. Its coordinates are in the outer page, not Vitest's test iframe.
const touch = async (element: Element) => {
  const box = element.getBoundingClientRect()
  let x = box.left + box.width / 2
  let y = box.top + box.height / 2
  let frame: Window = window
  while (frame.frameElement) {
    const frameBox = frame.frameElement.getBoundingClientRect()
    x = frameBox.left + x * frameBox.width / frame.innerWidth
    y = frameBox.top + y * frameBox.height / frame.innerHeight
    frame = frame.parent
  }
  await sendCdp('Emulation.setTouchEmulationEnabled', { enabled: true })
  await sendCdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
  await sendCdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

it('keeps the access menus in the dialog’s accessibility tree and above it', async () => {
  renderModal()
  await userEvent.click(page.getByRole('button', { name: 'Anyone with your link: Requires invite' }))
  await expectReachableMenuItem('menuitemradio', 'Can join')

  await userEvent.click(page.getByRole('button', { name: 'Bea: Member' }))
  await expectReachableMenuItem('menuitem', 'Remove Bea')
  // The dialog survives the menu's Escape.
  await expect.element(page.getByRole('dialog')).toBeVisible()
})

it('puts a warning card exactly the size of the link row in its place once links are off', async () => {
  renderModal()
  const linkTitle = page.getByText('Anyone with your link')
  await expect.element(linkTitle).toBeVisible()
  const linkRow = linkTitle.element().closest('.group')!
  const rowHeight = linkRow.getBoundingClientRect().height
  root!.unmount()
  container!.remove()

  renderModal(FROZEN_LINK, true, { containsRestrictedData: true, ownerInvitesOnly: true })
  const card = page.getByRole('note', { name: 'Share links are off' })
  await expect.element(card).toBeVisible()
  expect(page.getByText('Anyone with your link').query()).toBeNull()
  // To the nearest pixel: fractional heights can round apart, but a second line added 4px.
  expect(card.element().getBoundingClientRect().height).toBeCloseTo(rowHeight, 0)
})

it("shows a link's gadgets above the dialog when its label is hovered", async () => {
  renderModal()
  await openAdvanced()

  await userEvent.hover(page.getByText('2 gadgets · Cannot edit'))
  const title = page.getByText('Packing list')
  await expect.element(title).toBeVisible()

  // Visible is not enough: a list painted underneath the opaque dialog is visible too. The title
  // has to be what is actually on top at its own position.
  await expect.poll(() => isOnTop(title.element())).toBe(true)
  await expect.element(page.getByText('Budget tracker')).toBeVisible()
})

it('opens after mounting closed and exposes the gadget list to keyboard and assistive technology', async () => {
  renderModal(FROZEN_LINK, false)
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  await userEvent.click(page.getByRole('button', { name: 'Open sharing' }))
  await openAdvanced()
  await expect.element(countButton()).toBeVisible()

  for (let presses = 0; presses < 15 && document.activeElement !== countButton().element(); presses++) {
    await userEvent.tab()
  }
  await expect.element(countButton()).toHaveFocus()
  for (const name of ['Packing list', 'Budget tracker']) {
    const title = page.getByText(name, { exact: true })
    await expect.element(title).toBeVisible()
    expect(title.element().closest('[aria-hidden="true"], [inert]')).toBeNull()
    await expect.poll(() => isOnTop(title.element())).toBe(true)
  }

  await userEvent.tab()
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()
  await userEvent.tab({ shift: true })
  await expect.element(countButton()).toHaveFocus()
  await expect.element(page.getByText('Packing list')).toBeVisible()
  await userEvent.keyboard('{Escape}')
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()
  await expect.element(dialog()).toBeVisible()
})

it.each(['click', 'touch'] as const)('toggles the gadget list with %s and dismisses it outside without closing sharing', async (method) => {
  renderModal()
  await openAdvanced()
  await expect.element(countButton()).toBeVisible()
  const heading = page.getByRole('heading', { name: 'Advanced' })
  await userEvent.hover(heading)
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()
  const activate = (element: Element) => method === 'touch' ? touch(element) : userEvent.click(element)

  await activate(countButton().element())
  await expect.element(page.getByText('Packing list')).toBeVisible()
  await expect.element(page.getByText('Budget tracker')).toBeVisible()
  await activate(countButton().element())
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()

  await activate(countButton().element())
  await expect.element(page.getByText('Packing list')).toBeVisible()
  await activate(heading.element())
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()
  await expect.element(dialog()).toBeVisible()
})

it('keeps fifty gadgets inside a small viewport and scrolls the list to the last gadget', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(640, 480)
  renderModal({
    ...FROZEN_LINK,
    gadgets: Array.from({ length: 50 }, (_, id) => ({ id, title: `Gadget ${String(id + 1).padStart(2, '0')}` })),
  })
  await openAdvanced()
  await expect.element(countButton(50)).toBeVisible()
  await userEvent.click(countButton(50))
  const popup = page.getByRole('tooltip')
  const first = page.getByText('Gadget 01', { exact: true })
  const last = page.getByText('Gadget 50', { exact: true })
  await expect.element(first).toBeVisible()
  await expect.poll(() => isOnTop(first.element())).toBe(true)
  await expect.poll(() => popup.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0)
  await expect.poll(() => popup.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight)
  const bounds = popup.element().getBoundingClientRect()
  expect(bounds.left).toBeGreaterThanOrEqual(0)
  expect(bounds.right).toBeLessThanOrEqual(window.innerWidth)
  expect(last.element().getBoundingClientRect().top).toBeGreaterThan(bounds.bottom)

  await userEvent.wheel(first, { delta: { y: 10_000 } })

  await expect.poll(() => isOnTop(last.element())).toBe(true)
  const lastBox = last.element().getBoundingClientRect()
  const scrolledBounds = popup.element().getBoundingClientRect()
  // Within a pixel: fractional layout rounds the two boxes independently.
  expect(lastBox.top).toBeGreaterThanOrEqual(scrolledBounds.top - 1)
  expect(lastBox.bottom).toBeLessThanOrEqual(scrolledBounds.bottom + 1)
  expect(scrolledBounds.bottom).toBeLessThanOrEqual(window.innerHeight)
})

it('shows advisory preflight blocked, unverifiable, and verified states in the share dialog', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(960, 760)
  renderModal(FROZEN_LINK, true, {}, [
    { gatekeeperId: 1, vendorId: 'google', resourceTitle: 'Gmail (dan@cloudflare.com)' },
    { gatekeeperId: 2, vendorId: 'google', resourceTitle: 'Q3 Product Roadmap' },
    CRM_REQUIREMENT,
  ], {
    preflightShare: async (emails) => {
      const email = emails[0] ?? 'sam@cloudflare.com'
      return {
        connections: [
          {
            gatekeeperId: 1, vendorId: 'google', resourceType: 'gmail', title: 'Gmail (dan@cloudflare.com)',
            shareability: 'private', byRecipient: { [email]: { status: 'private', reason: 'Private to owner' } },
          },
          {
            gatekeeperId: 2, vendorId: 'google', resourceType: 'document', title: 'Q3 Product Roadmap',
            shareability: 'verifiable',
            byRecipient: { [email]: { status: 'denied', reason: 'Not shared', shareUrl: 'https://docs.google.com/document/d/abc/edit' } },
          },
          {
            gatekeeperId: 8, vendorId: 'salesforce', resourceType: 'account', title: 'Pipeline dashboard',
            shareability: 'unverifiable', byRecipient: { [email]: { status: 'unverifiable' } },
          },
        ],
      }
    },
  })

  const input = page.getByPlaceholder('Username or email')
  await userEvent.fill(input, 'sam@cloudflare.com')
  await userEvent.keyboard('{Enter}')

  await expect.element(page.getByText('2 connected resources may block access')).toBeVisible()
  await expect.element(page.getByText('Private', { exact: true })).toBeVisible()
  await expect.element(page.getByRole('link', { name: 'Share ↗' })).toBeVisible()
  await expect.element(page.getByText("Couldn't verify access to Pipeline dashboard automatically")).toBeVisible()

  const screenshotDir = import.meta.env.VITE_SCREENSHOT_DIR as string | undefined
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/1-blocked-and-unverifiable.png` })
  }

  await userEvent.click(page.getByRole('button', { name: 'Review ›' }))
  await expect.element(page.getByRole('heading', { name: 'Protected resources' })).toBeVisible()
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/2-protected-resources.png` })
  }
})

it('shows verified preflight state when all connected resources allow access', async () => {
  previousViewport = { width: window.innerWidth, height: window.innerHeight }
  await page.viewport(960, 760)
  renderModal(FROZEN_LINK, true, {}, [
    { gatekeeperId: 2, vendorId: 'google', resourceTitle: 'Q3 Product Roadmap' },
    { gatekeeperId: 3, vendorId: 'slack', resourceTitle: '#eng-weekly' },
  ], {
    preflightShare: async (emails) => {
      const email = emails[0] ?? 'verified@cloudflare.com'
      return {
        connections: [
          {
            gatekeeperId: 2, vendorId: 'google', resourceType: 'document', title: 'Q3 Product Roadmap',
            shareability: 'verifiable', byRecipient: { [email]: { status: 'allowed' } },
          },
          {
            gatekeeperId: 3, vendorId: 'slack', resourceType: 'conversation', title: '#eng-weekly',
            shareability: 'verifiable', byRecipient: { [email]: { status: 'allowed' } },
          },
        ],
      }
    },
  })

  const input = page.getByPlaceholder('Username or email')
  await userEvent.fill(input, 'verified@cloudflare.com')
  await userEvent.keyboard('{Enter}')

  await expect.element(page.getByText('✓ Verified access to 2 connected resources')).toBeVisible()
  const screenshotDir = import.meta.env.VITE_SCREENSHOT_DIR as string | undefined
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/3-verified.png` })
  }
})
