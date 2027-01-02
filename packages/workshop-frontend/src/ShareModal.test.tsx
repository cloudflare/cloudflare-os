// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import type * as ReactModule from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RpcPromise, type RpcStub } from 'capnweb'
import type {
  AffectedCollaborator,
  AiChatAuthorInfo,
  AiChatMetadata,
  AuthenticatedApi,
  CollaboratorAccess,
  CollaboratorGrant,
  PermissionEdge,
  CollaboratorInfo,
  LinkAccess,
  LinkPolicyInfo,
  WorkspaceMetadata,
  ShareLinkInfo,
  ObserverBindingNeed,
  Overseer,
  ServerConfig,
  ShareTarget as LinkTarget,
  UserDirectoryRecord,
} from '@gadgets/workshop-shared/api'
import { ADMIN_CONNECTION_ID } from '@gadgets/workshop-shared/api'
import { ServerConfigContext } from './ServerConfigContext'
import { NO_AGENT_OPTION_VALUE } from './modelSelection'

const toastAdd = vi.hoisted(() => vi.fn<(toast: unknown) => void>())
const navigate = vi.hoisted(() => vi.fn<(options: unknown) => void>())

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

const previousScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
Object.defineProperty(Element.prototype, 'scrollIntoView', {
  configurable: true,
  value: vi.fn<Element['scrollIntoView']>(),
})
afterAll(() => {
  if (previousScrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', previousScrollIntoView)
  } else {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})

vi.mock('@cloudflare/kumo', async () => {
  const { createContext, useContext } = await vi.importActual<typeof ReactModule>('react')
  const Dialog = Object.assign(
    ({ children }: { children: ReactNode }) => <dialog open>{children}</dialog>,
    {
      Root: ({ children }: { children: ReactNode }) => <>{children}</>,
      Title: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
      Description: ({ children }: { children: ReactNode }) => <p>{children}</p>,
      Close: ({ render }: { render: (props: object) => ReactElement }) =>
        render({ 'aria-label': 'Close' }),
    },
  )
  // Menus render their items inline, so a test picks an item without opening the menu: opening
  // and closing is Kumo's behavior. A radio pick reaches the group's onValueChange.
  const RadioChoice = createContext<{ value?: string; choose?: (value: string) => void }>({})
  const RadioItem = ({ children, value, disabled }: { children: ReactNode; value: string; disabled?: boolean }) => {
    const group = useContext(RadioChoice)
    return (
      <button
        type="button"
        role="menuitemradio"
        aria-checked={group.value === value}
        disabled={disabled}
        onClick={() => group.choose?.(value)}
      >
        {children}
      </button>
    )
  }
  const DropdownMenu = Object.assign(
    ({ children }: { children: ReactNode }) => <div>{children}</div>,
    {
      Trigger: ({ render }: { render: ReactElement }) => render,
      Content: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
      Item: ({ children, onClick, 'aria-label': label }: {
        children: ReactNode
        onClick: () => void
        'aria-label'?: string
      }) => <button type="button" role="menuitem" aria-label={label} onClick={onClick}>{children}</button>,
      RadioGroup: ({ children, value, onValueChange }: {
        children: ReactNode
        value?: string
        onValueChange: (value: string) => void
      }) => <RadioChoice.Provider value={{ value, choose: onValueChange }}>{children}</RadioChoice.Provider>,
      RadioItem,
      RadioItemIndicator: () => null,
      Separator: () => <hr />,
    },
  )
  return {
    Checkbox: ({ label, checked, onCheckedChange }: {
      label: ReactNode
      checked: boolean
      onCheckedChange: (checked: boolean) => void
    }) => (
      <label>
        <input type="checkbox" checked={checked} onChange={event => onCheckedChange(event.target.checked)} />
        {label}
      </label>
    ),
    Dialog,
    DropdownMenu,
    Tooltip: ({ children, content }: { children: ReactNode; content: ReactNode }) => (
      <span>{children}<span role="tooltip">{content}</span></span>
    ),
    useKumoToastManager: () => ({ add: toastAdd }),
  }
})

vi.mock('./components/WorkshopControls', () => ({
  WorkshopButton: ({ children, ...props }: ComponentProps<'button'>) => (
    <button type="button" {...props}>{children}</button>
  ),
  WorkshopIconButton: ({ children, ...props }: ComponentProps<'button'>) => (
    <button type="button" {...props}>{children}</button>
  ),
}))

vi.mock('./components/PersonAvatar', () => ({
  PersonAvatar: () => <span data-testid="avatar" />,
}))

const copyToClipboard = vi.fn<(text: string) => Promise<boolean>>(async () => true)
vi.mock('./clipboard', () => ({ copyToClipboard: (text: string) => copyToClipboard(text) }))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))
beforeEach(() => navigate.mockClear())

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

import ShareModal, { type ShareTarget } from './ShareModal'
import { rememberWorkspaceUrlId } from './workspaceUrlIds'

const METADATA = { id: 'trip-planner', title: 'Trip planner' } as WorkspaceMetadata
const WORKSPACE_URL = `${window.location.origin}/workspace/trip-planner`
// Gadget id 0 catches code that tests the id for truthiness instead of presence. Links name the
// gadget by its url id alone, never its WorkpieceId or its workspace.
const GADGET_URL_ID = '5f0c2a9eQ3xT7kLm9pRw2Z'
const GADGET_TARGET: ShareTarget = { kind: 'gadget', gadgetId: 0, urlId: GADGET_URL_ID, title: 'Itinerary' }
const GADGET_URL = `${window.location.origin}/gadget/${GADGET_URL_ID}`

const CURRENT_USER: AiChatAuthorInfo = { type: 'user', id: 'dan@cloudflare.com', name: 'Dan' }

const DOC_REQUIREMENT: ObserverBindingNeed = {
  gatekeeperId: 7,
  vendorId: 'google',
  resourceTitle: 'Q3 planning',
  resourceUrl: 'https://docs.google.com/document/d/quarterly',
}

const CRM_REQUIREMENT: ObserverBindingNeed = {
  gatekeeperId: 8,
  vendorId: 'salesforce',
  resourceTitle: 'Pipeline dashboard',
}

type OverseerOverrides = {
  requirements?: ObserverBindingNeed[]
  listObserverRequirements?: Overseer['listObserverRequirements']
  collaborators?: CollaboratorInfo[]
  listCollaborators?: () => Promise<CollaboratorInfo[]>
  linkPolicies?: LinkPolicyInfo[]
  listLinkPolicies?: Overseer['listLinkPolicies']
  addCollaborator?: Overseer['addCollaborator']
  changeCollaboratorAccess?: Overseer['changeCollaboratorAccess']
  removeCollaborator?: Overseer['removeCollaborator']
  previewRemoveCollaborator?: Overseer['previewRemoveCollaborator']
  previewSetLinkPolicy?: Overseer['previewSetLinkPolicy']
  setLinkPolicy?: Overseer['setLinkPolicy']
  shareLinks?: ShareLinkInfo[]
  newShareLinkKey?: Overseer['newShareLinkKey']
  previewRevokeShareLink?: Overseer['previewRevokeShareLink']
  revokeShareLink?: Overseer['revokeShareLink']
  listModels?: Overseer['listModels']
  newChat?: Overseer['newChat']
  getGatekeeperById?: Overseer['getGatekeeperById']
  deleteChat?: Overseer['deleteChat']
}

function fakeOverseer(overrides: OverseerOverrides = {}): RpcStub<Overseer> {
  return {
    listCollaborators: overrides.listCollaborators ?? (async () => overrides.collaborators ?? []),
    // A fresh array each call, as from the real RPC, so a test may change the list it passed.
    listLinkPolicies: overrides.listLinkPolicies ?? (async () => [...overrides.linkPolicies ?? []]),
    listObserverRequirements:
      overrides.listObserverRequirements ?? (async () => overrides.requirements ?? []),
    addCollaborator: overrides.addCollaborator ??
      (async (userId: string, grant: CollaboratorGrant) => profileFor(userId, grant, 'Ada')),
    changeCollaboratorAccess: overrides.changeCollaboratorAccess ?? (async () => []),
    removeCollaborator: overrides.removeCollaborator ?? (async () => []),
    previewRemoveCollaborator: overrides.previewRemoveCollaborator ?? (async () => []),
    previewSetLinkPolicy: overrides.previewSetLinkPolicy ?? (async () => []),
    setLinkPolicy: overrides.setLinkPolicy ?? (async () => []),
    listShareLinks: async () => [...overrides.shareLinks ?? []],
    newShareLinkKey: overrides.newShareLinkKey ?? (async () => ({ key: 'minted' })),
    previewRevokeShareLink: overrides.previewRevokeShareLink ?? (async () => []),
    revokeShareLink: overrides.revokeShareLink ?? (async () => []),
    listModels: overrides.listModels ?? (async () => []),
    newChat: overrides.newChat ?? (async () => 1),
    // The snapshot page's preview, which these tests leave taking its snapshot.
    getGadgetSnapshot: () =>
      Object.assign(Promise.withResolvers<never>().promise, { [Symbol.dispose]: () => {} }),
    getGatekeeperById: overrides.getGatekeeperById,
    deleteChat: overrides.deleteChat,
  } as unknown as RpcStub<Overseer>
}

// Pipelined gatekeeper stubs, recording each removal and any chat deleted, which none should be.
function connections(removeFailure?: Error, chatsUsing: Pick<AiChatMetadata, 'id' | 'title'>[] = []) {
  const removed: number[] = []
  const deletedChats: number[] = []
  // The fake stands in for the RpcPromise of a GatekeeperClient, of which it has what is called.
  const getGatekeeperById = ((id: number) => ({
    getId: async () => id,
    listChatsUsing: async () => chatsUsing,
    remove: async () => {
      if (removeFailure) throw removeFailure
      removed.push(id)
    },
    [Symbol.dispose]: () => {},
  })) as unknown as Overseer['getGatekeeperById']
  const deleteChat = (async (chatId: number) => { deletedChats.push(chatId) }) as Overseer['deleteChat']
  return { removed, deletedChats, getGatekeeperById, deleteChat }
}

type AuthenticatedApiOverrides = {
  listGatekeeperVendors?: AuthenticatedApi['listGatekeeperVendors']
  searchUsers?: (query: string, excludeIds: string[]) => Promise<UserDirectoryRecord[]>
}

function fakeAuthenticatedApi({
  listGatekeeperVendors = async () => [],
  searchUsers = async (query) => query ? [{
    id: `${query}@example.com`,
    name: query === 'ada' ? 'Ada' : query,
  }] : [],
}: AuthenticatedApiOverrides = {}): RpcStub<AuthenticatedApi> {
  return {
    listGatekeeperVendors,
    // Like the real stub, return a disposable RpcPromise.
    searchUsers: (query: string, excludeIds: string[]) => new RpcPromise(searchUsers(query, excludeIds)),
  } as unknown as RpcStub<AuthenticatedApi>
}

function click(element: Element) {
  return act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

function button(rendered: HTMLElement, label: string): HTMLButtonElement {
  const found = [...rendered.querySelectorAll('button')].find(candidate =>
    candidate.textContent?.trim() === label || candidate.getAttribute('aria-label') === label)
  if (!found) throw new Error(`No button labelled “${label}”`)
  return found
}

function resourcesPill(rendered: HTMLElement): HTMLButtonElement {
  const found = [...rendered.querySelectorAll('button')].find(candidate =>
    candidate.textContent?.startsWith('Protected resources'))
  if (!found) throw new Error('No Protected resources pill')
  return found
}

// The section a heading labels, such as the people list or the share links.
function sectionFor(rendered: HTMLElement, headingId: string): HTMLElement {
  const section = rendered.querySelector(`#${headingId}`)?.closest('section')
  if (!section) throw new Error(`No section with heading “${headingId}”`)
  return section as HTMLElement
}

// A collaborator's row within a section, found by the name it shows.
function personRow(section: HTMLElement, name: string): HTMLElement | null {
  const nameLine = [...section.querySelectorAll('p')].find(line => line.textContent === name)
  return nameLine?.closest<HTMLElement>('.group') ?? null
}

// Types into the people field and waits out the search debounce (200ms), so a directory lookup
// -- or the absence of one -- has had its chance to happen.
async function typeInto(input: HTMLInputElement, query: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  vi.useFakeTimers()
  try {
    await act(async () => {
      setValue.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => vi.advanceTimersByTimeAsync(225))
  } finally {
    vi.useRealTimers()
  }
}

async function typeDirectorySearch(rendered: HTMLElement, query: string) {
  await typeInto(rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!, query)
}

async function invite(rendered: HTMLElement, username: string) {
  await typeDirectorySearch(rendered, username)
  const option = rendered.querySelector<HTMLButtonElement>('[role="option"]')
  if (!option) throw new Error('Expected a directory search result.')
  await click(option)
  await click(button(rendered, 'Invite'))
}

// What general access is set to, as its menu's trigger names it.
function generalAccess(rendered: HTMLElement): string | undefined {
  const prefix = 'Anyone with link: '
  return rendered.querySelector(`button[aria-label^="${prefix}"]`)?.getAttribute('aria-label')?.slice(prefix.length)
}

// The choices of the access menu whose trigger's aria-label starts with `menu`, which the mock
// renders beside its trigger.
function accessChoices(rendered: HTMLElement, menu: string): (string | null)[] {
  const items = rendered.querySelector(`button[aria-label^="${menu}"]`)?.parentElement
    ?.querySelectorAll('[role="menuitemradio"]')
  return [...items ?? []].map(item => item.textContent)
}

// The item `label` of the access menu whose trigger's aria-label starts with `menu`, such as a
// person's row ("Gus: ") or the composer's ("Invite access: "). The mock renders a menu's items
// beside its trigger.
function accessChoice(rendered: HTMLElement, menu: string, label: string): HTMLButtonElement {
  const items = rendered.querySelector(`button[aria-label^="${menu}"]`)?.parentElement
    ?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []
  const item = [...items].find(candidate => candidate.textContent === label)
  if (!item) throw new Error(`No “${label}” choice in the “${menu}” menu`)
  return item
}

async function chooseAccess(rendered: HTMLElement, menu: string, label: string) {
  await click(accessChoice(rendered, menu, label))
}

function chooseGeneralAccess(rendered: HTMLElement, label: string) {
  return chooseAccess(rendered, 'Anyone with link: ', label)
}

// The dialog's own Copy link, in its footer.
function footerCopyLink(rendered: HTMLElement): HTMLButtonElement {
  return button(rendered, 'Copy link')
}

// Each person row's name in order, with a divider marked as "---".
function rowsInOrder(section: HTMLElement): string[] {
  return [...section.querySelectorAll('hr, .group > div > div > p:first-child')].map(node =>
    node.tagName === 'HR' ? '---' : node.textContent ?? '')
}

function peopleInput(rendered: HTMLElement): HTMLInputElement {
  return rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
}

function pressKey(input: HTMLInputElement, key: string) {
  return act(async () => input.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  ))
}

// The names staged in the composer, read from the chips' remove buttons. The people list's own
// remove buttons live inside a <section>, so they are left out.
function stagedNames(rendered: HTMLElement): string[] {
  return [...rendered.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]')]
    .filter(remove => remove.closest('section') === null)
    .map(remove => remove.getAttribute('aria-label')!.slice('Remove '.length))
}

function accessFor(grant: CollaboratorGrant): CollaboratorAccess {
  if (grant === 'workspace') return { role: 'build' }
  return grant.mode === 'view'
    ? { role: 'use', gadgetIds: [grant.gadgetId], viewOnly: [grant.gadgetId] }
    : { role: 'use', gadgetIds: [grant.gadgetId] }
}

function profileFor(userId: string, grant: CollaboratorGrant, name: string): CollaboratorInfo {
  return { profile: { type: 'user', id: userId, name }, access: accessFor(grant), addedBy: [] }
}

function collaborator(
  userId: string,
  name: string,
  access: CollaboratorAccess,
  addedBy: PermissionEdge[] = [],
): CollaboratorInfo {
  return { profile: { type: 'user', id: userId, name }, access, addedBy }
}

const CREATED = new Date('2026-08-01T00:00:00Z')
// The role, gadget and mode of an edge granting `grant`.
const edgeScope = (grant: CollaboratorGrant) => grant === 'workspace'
  ? { role: 'build' as const }
  : { role: 'use' as const, gadgetId: grant.gadgetId, ...(grant.mode ? { mode: grant.mode } : {}) }
const invitedBy = (sharer: string, grant: CollaboratorGrant): PermissionEdge =>
  ({ ...edgeScope(grant), created: CREATED, type: 'user', sharer })
const viaLink = (grant: CollaboratorGrant): PermissionEdge =>
  ({ ...edgeScope(grant), created: CREATED, type: 'link' })
const viaShareKey = (keyId: string, grant: CollaboratorGrant): PermissionEdge =>
  ({ ...edgeScope(grant), created: CREATED, type: 'shareKey', keyId })
const policy = (target: LinkTarget, access: LinkAccess): LinkPolicyInfo =>
  ({ target, access })
const affected = (info: CollaboratorInfo, newAccess: CollaboratorAccess | null): AffectedCollaborator =>
  ({ profile: info.profile, addedBy: info.addedBy, oldAccess: info.access, newAccess })

const BUILD_MEMBER = collaborator('bea@example.com', 'Bea', { role: 'build' }, [
  invitedBy(CURRENT_USER.id, 'workspace'),
])
// Holds the dialog's gadget (0) by invitation and another gadget (1) through its link.
const GADGET_RECIPIENT = collaborator('gus@example.com', 'Gus', { role: 'use', gadgetIds: [0, 1] }, [
  invitedBy(CURRENT_USER.id, { gadgetId: 0 }),
  viaLink({ gadgetId: 1 }),
])
const OTHER_GADGET_RECIPIENT = collaborator('hal@example.com', 'Hal', { role: 'use', gadgetIds: [1] }, [
  invitedBy(CURRENT_USER.id, { gadgetId: 1 }),
])

// jsdom has no ResizeObserver; the stub records each observer so a test can fire its callback
// and check it was disconnected.
type RecordedResizeObserver = { targets: Element[]; callback: () => void; disconnect: ReturnType<typeof vi.fn<() => void>> }
const resizeObservers: RecordedResizeObserver[] = []

describe('ShareModal', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  beforeEach(() => {
    copyToClipboard.mockClear()
    toastAdd.mockClear()
    resizeObservers.length = 0
    vi.stubGlobal('ResizeObserver', class {
      readonly #record: RecordedResizeObserver
      constructor(callback: () => void) {
        this.#record = { targets: [], callback, disconnect: vi.fn<() => void>() }
        resizeObservers.push(this.#record)
      }
      observe(target: Element) { this.#record.targets.push(target) }
      disconnect() { this.#record.disconnect() }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    act(() => root?.unmount())
    container?.remove()
    root = undefined
    container = undefined
  })

  // The last rendered tree, parameterised on `open` so a test can close and reopen the dialog the
  // way its parent would (the component stays mounted either way), and on the metadata so a test
  // can deliver a live update.
  let renderTree: (open: boolean, metadata?: WorkspaceMetadata) => ReactNode
  let serverConfig: ServerConfig

  async function render(
    overseer: RpcStub<Overseer>,
    authenticatedApi = fakeAuthenticatedApi(),
    metadata: WorkspaceMetadata = METADATA,
    { userSearchEnabled = true, snapshotSharingEnabled = true, target = { kind: 'workspace' } }: {
      userSearchEnabled?: boolean
      snapshotSharingEnabled?: boolean
      target?: ShareTarget
    } = {},
  ) {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    serverConfig = { userSearchEnabled, snapshotSharingEnabled } as ServerConfig
    renderTree = (open, currentMetadata = metadata) => (
      <ServerConfigContext.Provider value={serverConfig}>
        <ShareModal
          open={open}
          onClose={() => {}}
          overseer={overseer}
          metadata={currentMetadata}
          target={target}
          currentUser={CURRENT_USER}
          authenticatedApi={authenticatedApi}
        />
      </ServerConfigContext.Provider>
    )
    await act(async () => { root!.render(renderTree(true)) })
    // Let the load effects settle.
    await act(async () => { await Promise.resolve() })
    return document.body
  }

  async function setOpen(open: boolean) {
    await act(async () => { root!.render(renderTree(open)) })
    await act(async () => { await Promise.resolve() })
  }

  // Delivers a changed ServerConfig to the open dialog, as a reconnect does.
  async function setSnapshotSharing(snapshotSharingEnabled: boolean) {
    serverConfig = { ...serverConfig, snapshotSharingEnabled }
    await setOpen(true)
  }

  function renderGadget(overseer: RpcStub<Overseer>, authenticatedApi = fakeAuthenticatedApi(),
                        { snapshotSharingEnabled = true } = {}) {
    return render(overseer, authenticatedApi, METADATA, { target: GADGET_TARGET, snapshotSharingEnabled })
  }

  async function updateMetadata(metadata: WorkspaceMetadata) {
    await act(async () => { root!.render(renderTree(true, metadata)) })
  }

  it('keeps Invite disabled until a recipient can be submitted', async () => {
    const rendered = await render(fakeOverseer())
    expect(button(rendered, 'Invite').disabled).toBe(true)

    await invite(rendered, 'ada')
    expect(button(rendered, 'Invite').disabled).toBe(true)
  })

  it('excludes existing people and submits the selected directory result id', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Ada Lovelace'))
    const existingCollaborator: CollaboratorInfo = {
      profile: { type: 'user', id: 'maximo@cloudflare.com', name: 'maximo' },
      access: { role: 'build' },
      addedBy: [invitedBy(CURRENT_USER.id, 'workspace')],
    }
    const searchUsers = vi.fn<(
      query: string,
      excludeIds: string[],
    ) => Promise<UserDirectoryRecord[]>>(async () => [
      { id: 'ada@cloudflare.com', name: 'Ada Lovelace' },
    ])
    const rendered = await render(
      fakeOverseer({ addCollaborator, collaborators: [existingCollaborator] }),
      fakeAuthenticatedApi({ searchUsers }),
    )

    await typeDirectorySearch(rendered, 'love')
    expect(searchUsers).toHaveBeenCalledWith('love', [
      'dan@cloudflare.com',
      'maximo@cloudflare.com',
    ])
    expect(rendered.textContent).toContain('Ada Lovelace')
    expect(rendered.textContent).toContain('ada@cloudflare.com')

    const option = rendered.querySelector<HTMLButtonElement>('[role="option"]')!
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => option.dispatchEvent(mouseDown))
    expect(mouseDown.defaultPrevented).toBe(true)
    await act(async () => {
      option.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      option.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Picking a result stages it as a chip and clears the field for the next name.
    expect(stagedNames(rendered)).toEqual(['Ada Lovelace (ada@cloudflare.com)'])
    expect(peopleInput(rendered).value).toBe('')
    await click(button(rendered, 'Invite'))

    expect(addCollaborator).toHaveBeenCalledWith('ada@cloudflare.com', 'workspace')
    expect(stagedNames(rendered)).toEqual([])
  })

  it('submits the highlighted result from the primary Invite action', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Ada Lovelace'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({
        searchUsers: async () => [{ id: 'ada@cloudflare.com', name: 'Ada Lovelace' }],
      }),
    )

    await typeDirectorySearch(rendered, 'ada')
    expect(rendered.querySelector('[role="option"][aria-selected="true"]')?.textContent)
      .toContain('Ada Lovelace')
    await click(button(rendered, 'Invite'))

    expect(addCollaborator).toHaveBeenCalledWith('ada@cloudflare.com', 'workspace')
  })

  it('excludes the workspace owner when the caller is a collaborator', async () => {
    const searchUsers = vi.fn<(
      query: string,
      excludeIds: string[],
    ) => Promise<UserDirectoryRecord[]>>(async () => [])
    const rendered = await render(
      fakeOverseer(),
      fakeAuthenticatedApi({ searchUsers }),
      { ...METADATA, owner: { type: 'user', id: 'owner@cloudflare.com', name: 'Owner' } } as WorkspaceMetadata,
    )

    await typeDirectorySearch(rendered, 'own')
    expect(searchUsers).toHaveBeenCalledWith('own', ['dan@cloudflare.com', 'owner@cloudflare.com'])
  })

  it('waits for the membership list before searching', async () => {
    const membership = deferred<CollaboratorInfo[]>()
    const existingCollaborator: CollaboratorInfo = {
      profile: { type: 'user', id: 'maximo@cloudflare.com', name: 'Maximo' },
      access: { role: 'build' },
      addedBy: [invitedBy(CURRENT_USER.id, 'workspace')],
    }
    const searchUsers = vi.fn<NonNullable<AuthenticatedApiOverrides['searchUsers']>>(async () => [])
    const rendered = await render(
      fakeOverseer({ listCollaborators: () => membership.promise }),
      fakeAuthenticatedApi({ searchUsers }),
    )

    await typeDirectorySearch(rendered, 'ada')
    expect(searchUsers).not.toHaveBeenCalled()
    expect(button(rendered, 'Invite').disabled).toBe(true)

    vi.useFakeTimers()
    try {
      await act(async () => {
        membership.resolve([existingCollaborator])
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => vi.advanceTimersByTimeAsync(225))
    } finally {
      vi.useRealTimers()
    }

    expect(searchUsers).toHaveBeenCalledWith('ada', [
      'dan@cloudflare.com',
      'maximo@cloudflare.com',
    ])
  })

  it('submits a typed exact id when the directory has not indexed the account', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Dormant User'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'dormant@example.com')
    expect(rendered.textContent).toContain('No users found.')
    const input = peopleInput(rendered)
    await pressKey(input, 'Enter')
    expect(addCollaborator).not.toHaveBeenCalled()

    // Enter on the now-empty field sends everyone staged.
    await pressKey(input, 'Enter')
    expect(addCollaborator).toHaveBeenCalledWith('dormant@example.com', 'workspace')
  })

  it('stages a typed id as a chip and clears the field', async () => {
    const rendered = await render(
      fakeOverseer(),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'dormant@example.com')
    await pressKey(peopleInput(rendered), 'Enter')

    expect(stagedNames(rendered)).toEqual(['dormant@example.com'])
    expect(peopleInput(rendered).value).toBe('')
    expect(rendered.querySelector('[role="listbox"]')).toBeNull()
  })

  it('never queries the directory and invites by exact id when user search is off', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Grace Hopper'))
    const searchUsers = vi.fn<(
      query: string,
      excludeIds: string[],
    ) => Promise<UserDirectoryRecord[]>>(async () => [
      { id: 'grace@example.com', name: 'Grace Hopper' },
    ])
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers }),
      METADATA,
      { userSearchEnabled: false },
    )

    expect(rendered.querySelector('input[aria-label="Search people"]')).toBeNull()
    const input = rendered.querySelector<HTMLInputElement>('input[aria-label="Username or email"]')!
    expect(input.getAttribute('role')).toBeNull()
    expect(button(rendered, 'Invite').disabled).toBe(true)

    await typeInto(input, 'grace@example.com')

    expect(searchUsers).not.toHaveBeenCalled()
    expect(rendered.querySelector('[role="listbox"]')).toBeNull()
    expect(button(rendered, 'Invite').disabled).toBe(false)
    await click(button(rendered, 'Invite'))

    expect(addCollaborator).toHaveBeenCalledWith('grace@example.com', 'workspace')
    expect(toastAdd).toHaveBeenCalledWith({ title: 'Added Grace Hopper as a collaborator.', variant: 'success' })
  })

  it('tells apart two staged accounts with one display name', async () => {
    const rendered = await render(fakeOverseer(), fakeAuthenticatedApi({
      searchUsers: async (_query, excludeIds) => [
        { id: 'alex.smith@example.com', name: 'Alex Smith' },
        { id: 'alex.smith2@example.com', name: 'Alex Smith' },
      ].filter(user => !excludeIds.includes(user.id)),
    }))

    await typeDirectorySearch(rendered, 'alex')
    await click(rendered.querySelector<HTMLButtonElement>('[role="option"]')!)
    await typeDirectorySearch(rendered, 'alex')
    await click(rendered.querySelector<HTMLButtonElement>('[role="option"]')!)

    // The chips carry the id as well as the name, so the two are not interchangeable.
    expect(stagedNames(rendered)).toEqual([
      'Alex Smith (alex.smith@example.com)',
      'Alex Smith (alex.smith2@example.com)',
    ])
    expect(rendered.textContent).toContain('alex.smith@example.com')
    expect(rendered.textContent).toContain('alex.smith2@example.com')

    await click(button(rendered, 'Remove Alex Smith (alex.smith2@example.com)'))
    expect(stagedNames(rendered)).toEqual(['Alex Smith (alex.smith@example.com)'])
  })

  it('does not submit a raw query while search is pending', async () => {
    const pending = deferred<UserDirectoryRecord[]>()
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>()
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => pending.promise }),
    )

    await typeDirectorySearch(rendered, 'alex')
    const input = rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    expect(button(rendered, 'Invite').disabled).toBe(true)
    await act(async () => input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ))
    expect(addCollaborator).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve([{ id: 'alex.smith@example.com', name: 'Alex Smith' }])
      await Promise.resolve()
    })
    // Enter stages the highlighted match rather than submitting the raw text.
    await act(async () => input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ))
    expect(stagedNames(rendered)).toEqual(['Alex Smith (alex.smith@example.com)'])
    expect(input.value).toBe('')
    expect(addCollaborator).not.toHaveBeenCalled()
  })

  it('keeps Invite disabled while a typed name is still searching, even with chips staged', async () => {
    const pending = deferred<UserDirectoryRecord[]>()
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      async (userId, grant) => profileFor(userId, grant, userId))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({
        searchUsers: async query => query === 'grace' ? pending.promise : [],
      }),
    )
    const input = peopleInput(rendered)

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])

    // A click must not send the chips and silently leave the typed name behind.
    await typeDirectorySearch(rendered, 'grace')
    expect(button(rendered, 'Invite').disabled).toBe(true)
    await click(button(rendered, 'Invite'))
    expect(addCollaborator).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve([])
      await Promise.resolve()
    })
    const invite = button(rendered, 'Invite 2 people')
    expect(invite.disabled).toBe(false)
    await click(invite)
    expect(addCollaborator.mock.calls.map(([userId]) => userId)).toEqual(['ada@example.com', 'grace'])
  })

  it('still invites the typed canonical id when unrelated users match it', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Alex'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [{ id: 'alexander@example.com', name: 'Alexander' }] }),
    )

    // The directory is backfilled lazily, so "alex" may be a real account it has not indexed yet.
    await typeDirectorySearch(rendered, 'alex')
    expect(rendered.textContent).toContain('Alexander')
    const exactOption = [...rendered.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      .find(option => option.textContent?.includes('Add “alex” exactly'))
    expect(exactOption).toBeDefined()
    await click(exactOption!)
    expect(stagedNames(rendered)).toEqual(['alex'])
    await click(button(rendered, 'Invite'))
    expect(addCollaborator).toHaveBeenCalledWith('alex', 'workspace')
  })

  it('falls back to a direct invite when the directory lookup fails', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Dormant User'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => { throw new Error('offline') } }),
    )

    await typeDirectorySearch(rendered, 'dormant@example.com')
    expect(rendered.textContent).toContain('User search is temporarily unavailable.')
    expect(button(rendered, 'Invite').disabled).toBe(false)
    const input = peopleInput(rendered)
    await pressKey(input, 'Enter')
    await pressKey(input, 'Enter')
    expect(addCollaborator).toHaveBeenCalledWith('dormant@example.com', 'workspace')
    consoleError.mockRestore()
  })

  it('hides the result popover on blur or Escape and keeps the query', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(async (userId, grant) => profileFor(userId, grant, 'Alex'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [{ id: 'alexander@example.com', name: 'Alexander' }] }),
    )
    const input = rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    const listbox = () => rendered.querySelector('[role="listbox"]')

    await typeDirectorySearch(rendered, 'alex')
    expect(listbox()).not.toBeNull()
    expect(input.getAttribute('aria-expanded')).toBe('true')

    // Tabbing on to the Invite button must not leave the list covering it.
    await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    expect(listbox()).toBeNull()
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(input.getAttribute('aria-activedescendant')).toBeNull()
    expect(input.value).toBe('alex')
    expect(button(rendered, 'Invite').disabled).toBe(false)

    await act(async () => input.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))
    expect(listbox()).not.toBeNull()

    // Escape closes the popover without reaching the dialog, and Enter then submits the typed id.
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    const dialogSawEscape = vi.fn<(event: Event) => void>()
    document.addEventListener('keydown', dialogSawEscape)
    try {
      await act(async () => input.dispatchEvent(escape))
    } finally {
      document.removeEventListener('keydown', dialogSawEscape)
    }
    expect(escape.defaultPrevented).toBe(true)
    expect(dialogSawEscape).not.toHaveBeenCalled()
    expect(listbox()).toBeNull()
    await pressKey(input, 'Enter')
    expect(stagedNames(rendered)).toEqual(['alex'])
    await pressKey(input, 'Enter')
    expect(addCollaborator).toHaveBeenCalledWith('alex', 'workspace')

    // Arrow keys reopen the list instead of moving a hidden highlight.
    await typeDirectorySearch(rendered, 'alex')
    await act(async () => input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    ))
    expect(listbox()).toBeNull()
    await act(async () => input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    ))
    expect(listbox()).not.toBeNull()
    expect(input.getAttribute('aria-activedescendant'))
      .toBe(`${input.getAttribute('aria-controls')}-option-0`)
  })

  it('follows the composer when chips change its height while results are open', async () => {
    const rendered = await render(
      fakeOverseer(),
      fakeAuthenticatedApi({ searchUsers: async () => [{ id: 'grace@example.com', name: 'Grace' }] }),
    )
    const input = peopleInput(rendered)
    const composer = rendered.querySelector<HTMLElement>('[data-testid="people-composer"]')!

    await typeDirectorySearch(rendered, 'grace')
    const listbox = rendered.querySelector<HTMLElement>('[role="listbox"]')!
    const observer = resizeObservers.find(candidate => candidate.targets.includes(composer))
    expect(observer).toBeDefined()

    // A chip wrapping on to a new line pushes the composer's bottom edge down; the list follows.
    composer.getBoundingClientRect = () =>
      ({ top: 80, bottom: 120, left: 0, right: 300, width: 300, height: 40 }) as DOMRect
    await act(async () => observer!.callback())
    expect(listbox.style.top).toBe('128px')
    expect(listbox.style.width).toBe('300px')

    await pressKey(input, 'Escape')
    expect(rendered.querySelector('[role="listbox"]')).toBeNull()
    expect(observer!.disconnect).toHaveBeenCalled()
  })

  it('ignores stale searches and selects the highlighted result with Enter', async () => {
    const first = deferred<UserDirectoryRecord[]>()
    const second = deferred<UserDirectoryRecord[]>()
    const searchUsers = vi.fn<(
      query: string,
      excludeIds: string[],
    ) => Promise<UserDirectoryRecord[]>>(
      query => query === 'ada' ? first.promise : second.promise,
    )
    const rendered = await render(
      fakeOverseer(),
      fakeAuthenticatedApi({ searchUsers }),
    )

    await typeDirectorySearch(rendered, 'ada')
    await typeDirectorySearch(rendered, 'grace')
    await act(async () => {
      second.resolve([{ id: 'grace@example.com', name: 'Grace Hopper' }])
      await Promise.resolve()
    })
    expect(rendered.textContent).toContain('Grace Hopper')

    await act(async () => {
      first.resolve([{ id: 'ada@example.com', name: 'Ada Lovelace' }])
      await Promise.resolve()
    })
    expect(rendered.textContent).not.toContain('Ada Lovelace')

    const input = peopleInput(rendered)
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(stagedNames(rendered)).toEqual(['Grace Hopper (grace@example.com)'])
    expect(input.value).toBe('')
  })

  it('invites everyone staged with one refetch', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      async (userId, grant) => profileFor(userId, grant,
        userId === 'ada@example.com' ? 'Ada Lovelace' : 'Grace Hopper'))
    const listCollaborators = vi.fn<() => Promise<CollaboratorInfo[]>>(async () => [])
    const searchUsers = vi.fn<NonNullable<AuthenticatedApiOverrides['searchUsers']>>(
      async query => query === 'ada' ? [{ id: 'ada@example.com', name: 'Ada Lovelace' }] : [])
    const rendered = await render(
      fakeOverseer({ addCollaborator, listCollaborators }),
      fakeAuthenticatedApi({ searchUsers }),
    )
    const loadsBefore = listCollaborators.mock.calls.length

    await typeDirectorySearch(rendered, 'ada')
    await click(rendered.querySelector<HTMLButtonElement>('[role="option"]')!)
    await typeDirectorySearch(rendered, 'grace@example.com')
    // A staged person is not suggested again.
    expect(searchUsers).toHaveBeenLastCalledWith('grace@example.com', ['dan@cloudflare.com', 'ada@example.com'])
    await pressKey(peopleInput(rendered), 'Enter')
    expect(stagedNames(rendered)).toEqual(['Ada Lovelace (ada@example.com)', 'grace@example.com'])

    await click(button(rendered, 'Invite 2 people'))

    expect(addCollaborator).toHaveBeenCalledTimes(2)
    expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', 'workspace')
    expect(addCollaborator).toHaveBeenCalledWith('grace@example.com', 'workspace')
    expect(listCollaborators).toHaveBeenCalledTimes(loadsBefore + 1)
    expect(stagedNames(rendered)).toEqual([])
    expect(toastAdd).toHaveBeenCalledWith({
      title: 'Added Ada Lovelace and Grace Hopper as collaborators.',
      variant: 'success',
    })
  })

  it('counts the typed name in the Invite label and sends it with the chips', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      async (userId, grant) => profileFor(userId, grant, userId))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(peopleInput(rendered), 'Enter')
    expect(button(rendered, 'Invite').disabled).toBe(false)
    await typeDirectorySearch(rendered, 'grace@example.com')

    await click(button(rendered, 'Invite 2 people'))

    expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', 'workspace')
    expect(addCollaborator).toHaveBeenCalledWith('grace@example.com', 'workspace')
  })

  it('keeps a chip staged during a pending batch and blocks removal until it settles', async () => {
    const pending = deferred<CollaboratorInfo | null>()
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      (userId, grant) => userId === 'ada@example.com'
        ? pending.promise
        : Promise.resolve(profileFor(userId, grant, 'Grace Hopper')))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )
    const input = peopleInput(rendered)

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    await pressKey(input, 'Enter')
    expect(addCollaborator).toHaveBeenCalledTimes(1)
    expect(button(rendered, 'Inviting…').disabled).toBe(true)

    // A name staged while the batch is in flight waits for the next one; the in-flight chip
    // cannot be taken back.
    await typeDirectorySearch(rendered, 'grace@example.com')
    await pressKey(input, 'Enter')
    expect(stagedNames(rendered)).toEqual(['ada@example.com', 'grace@example.com'])
    await pressKey(input, 'Backspace')
    expect(stagedNames(rendered)).toEqual(['ada@example.com', 'grace@example.com'])
    expect(button(rendered, 'Remove ada@example.com').disabled).toBe(true)

    await act(async () => {
      pending.resolve(profileFor('ada@example.com', 'workspace', 'Ada Lovelace'))
      await Promise.resolve()
    })
    expect(stagedNames(rendered)).toEqual(['grace@example.com'])
    expect(toastAdd).toHaveBeenCalledWith({
      title: 'Added Ada Lovelace as a collaborator.',
      variant: 'success',
    })
    expect(addCollaborator).toHaveBeenCalledTimes(1)
    expect(button(rendered, 'Invite').disabled).toBe(false)

    await pressKey(input, 'Enter')
    expect(addCollaborator).toHaveBeenLastCalledWith('grace@example.com', 'workspace')
    expect(stagedNames(rendered)).toEqual([])
  })

  it('keeps an in-flight invite and its failure across close and reopen', async () => {
    const pending = deferred<CollaboratorInfo | null>()
    const rendered = await render(
      fakeOverseer({ addCollaborator: () => pending.promise }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(peopleInput(rendered), 'Enter')
    await pressKey(peopleInput(rendered), 'Enter')

    await setOpen(false)
    await setOpen(true)
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])
    expect(button(rendered, 'Remove ada@example.com').disabled).toBe(true)

    const refusal = 'Sharing is disabled for this workspace.'
    await act(async () => {
      pending.reject(new Error(refusal))
      await Promise.resolve()
    })
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])
    expect(rendered.querySelector('[role="alert"]')?.textContent)
      .toContain(`ada@example.com: ${refusal}`)
    expect(toastAdd).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'error' }))
  })

  it('shows a failure that landed while the dialog was closed and drops unsent chips', async () => {
    const pending = deferred<CollaboratorInfo | null>()
    const rendered = await render(
      fakeOverseer({ addCollaborator: () => pending.promise }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(peopleInput(rendered), 'Enter')
    await pressKey(peopleInput(rendered), 'Enter')

    const refusal = 'Sharing is disabled for this workspace.'
    await setOpen(false)
    await act(async () => {
      pending.reject(new Error(refusal))
      await Promise.resolve()
    })
    await setOpen(true)
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])
    expect(rendered.querySelector('[role="alert"]')?.textContent)
      .toContain(`ada@example.com: ${refusal}`)

    // A chip that was never sent does not survive a fresh open; the failed one does.
    await typeDirectorySearch(rendered, 'grace@example.com')
    await pressKey(peopleInput(rendered), 'Enter')
    expect(stagedNames(rendered)).toEqual(['ada@example.com', 'grace@example.com'])
    await setOpen(false)
    await setOpen(true)
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])
  })

  it('counts a re-typed staged id once', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      async (userId, grant) => profileFor(userId, grant, 'Ada Lovelace'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(peopleInput(rendered), 'Enter')
    await typeDirectorySearch(rendered, 'ada@example.com')

    expect(rendered.textContent).not.toContain('Invite 2 people')
    await click(button(rendered, 'Invite'))

    expect(addCollaborator).toHaveBeenCalledTimes(1)
    expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', 'workspace')
  })

  it('removes a chip with its button or Backspace on an empty field', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>()
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )
    const input = peopleInput(rendered)

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    await typeDirectorySearch(rendered, 'grace@example.com')
    await pressKey(input, 'Enter')
    expect(stagedNames(rendered)).toEqual(['ada@example.com', 'grace@example.com'])

    await click(button(rendered, 'Remove ada@example.com'))
    expect(stagedNames(rendered)).toEqual(['grace@example.com'])

    await pressKey(input, 'Backspace')
    expect(stagedNames(rendered)).toEqual([])
    expect(button(rendered, 'Invite').disabled).toBe(true)
    expect(addCollaborator).not.toHaveBeenCalled()
  })

  it('announces staged and removed people for screen readers', async () => {
    const rendered = await render(fakeOverseer(), fakeAuthenticatedApi({ searchUsers: async () => [] }))
    const input = peopleInput(rendered)
    const notice = () => rendered.querySelector('[role="status"][aria-live]')?.textContent

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    expect(notice()).toBe('Added ada@example.com.')

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    expect(notice()).toBe('ada@example.com is already listed.')
    expect(stagedNames(rendered)).toEqual(['ada@example.com'])

    await click(button(rendered, 'Remove ada@example.com'))
    expect(notice()).toBe('Removed ada@example.com.')
    expect(stagedNames(rendered)).toEqual([])
  })

  it('keeps an unknown account on its chip while the others are added', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>(
      async (userId, grant) => userId === 'nobody@example.com'
        ? null
        : profileFor(userId, grant, 'Ada Lovelace'))
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({ searchUsers: async () => [] }),
    )
    const input = peopleInput(rendered)

    await typeDirectorySearch(rendered, 'ada@example.com')
    await pressKey(input, 'Enter')
    await typeDirectorySearch(rendered, 'nobody@example.com')
    await pressKey(input, 'Enter')
    await pressKey(input, 'Enter')

    expect(stagedNames(rendered)).toEqual(['nobody@example.com'])
    expect(rendered.querySelector('[role="alert"]')?.textContent)
      .toContain('nobody@example.com: No account found for that username or email.')
    expect(toastAdd).toHaveBeenCalledWith({
      title: 'Added Ada Lovelace as a collaborator.',
      variant: 'success',
    })
    expect(toastAdd).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'error' }))
    expect(input.disabled).toBe(false)
    expect(button(rendered, 'Invite').disabled).toBe(false)
  })

  it('does not expose results from the previous query', async () => {
    const addCollaborator = vi.fn<NonNullable<OverseerOverrides['addCollaborator']>>()
    const rendered = await render(
      fakeOverseer({ addCollaborator }),
      fakeAuthenticatedApi({
        searchUsers: async query => query === 'ada'
          ? [{ id: 'ada@example.com', name: 'Ada Lovelace' }]
          : [],
      }),
    )
    await typeDirectorySearch(rendered, 'ada')
    expect(rendered.textContent).toContain('Ada Lovelace')

    const input = rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(input, 'grace')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })

    expect(input.value).toBe('grace')
    expect(rendered.textContent).not.toContain('Ada Lovelace')
    expect(input.getAttribute('aria-activedescendant')).toBeNull()
    expect(rendered.querySelector('[role="option"]')).toBeNull()
    expect(stagedNames(rendered)).toEqual([])
    expect(button(rendered, 'Invite').disabled).toBe(true)
    expect(addCollaborator).not.toHaveBeenCalled()
  })

  it('scrolls only the result list for keyboard navigation', async () => {
    const results = Array.from({ length: 10 }, (_, index) => ({
      id: `user${index}@example.com`,
      name: `User ${index}`,
    }))
    const rendered = await render(
      fakeOverseer(),
      fakeAuthenticatedApi({ searchUsers: async () => results }),
    )
    await typeDirectorySearch(rendered, 'user')

    const input = rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    const listbox = rendered.querySelector<HTMLDivElement>('[role="listbox"]')!
    const modalScroller = input.closest<HTMLDivElement>('.chat-panel')!
    expect(listbox.closest('dialog')).not.toBeNull()
    const targetId = `${input.getAttribute('aria-controls')}-option-6`
    const target = document.getElementById(targetId)!
    listbox.getBoundingClientRect = () => ({
      top: 100, bottom: 286, left: 0, right: 600, width: 600, height: 186,
      x: 0, y: 100, toJSON: () => ({}),
    })
    target.getBoundingClientRect = () => ({
      top: 388, bottom: 436, left: 0, right: 600, width: 600, height: 48,
      x: 0, y: 388, toJSON: () => ({}),
    })
    modalScroller.scrollTop = 31

    await act(async () => {
      for (let index = 0; index < 6; index++) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      }
    })

    expect(input.getAttribute('aria-activedescendant')).toBe(targetId)
    expect(listbox.scrollTop).toBe(150)
    expect(modalScroller.scrollTop).toBe(31)
  })

  it('lists the resources recipients must verify for the dialog’s grant behind the footer pill', async () => {
    const listObserverRequirements = vi.fn<Overseer['listObserverRequirements']>(
      async grant => grant === 'workspace' ? [DOC_REQUIREMENT, CRM_REQUIREMENT] : [DOC_REQUIREMENT])
    const rendered = await render(fakeOverseer({ listObserverRequirements }), fakeAuthenticatedApi(),
      METADATA, { target: GADGET_TARGET })

    expect(listObserverRequirements.mock.calls).toEqual([[{ gadgetId: 0 }]])
    const pill = resourcesPill(rendered)
    expect(pill.textContent).toContain('(1)')
    expect(rendered.textContent).not.toContain('Q3 planning')

    await click(pill)
    expect(rendered.querySelector('h2')?.textContent).toBe('Protected resources')
    expect(rendered.textContent).toContain('before they can use this gadget')
    expect(rendered.textContent).toContain('Q3 planning')
    expect(rendered.textContent).toContain('https://docs.google.com/document/d/quarterly')
    expect(rendered.textContent).not.toContain('Pipeline dashboard')

    await click(rendered.querySelector<HTMLElement>('button[aria-label="Back to sharing"]')!)
    expect(rendered.querySelector('h2')?.textContent).toBe('Share “Itinerary”')
  })

  it('keeps live resource paths visible while composing a view-only invite, counting each connection once', async () => {
    const rendered = await renderGadget(fakeOverseer({ requirements: [{
      ...DOC_REQUIREMENT,
      paths: [
        [],
        [
          { type: 'agentSpawner', id: 8, title: 'Lookup agent' },
          { type: 'gadget', id: 9, title: 'Lookup gadget' },
        ],
      ],
    }] }))

    await chooseAccess(rendered, 'Invite access: ', 'Can view')
    const pill = resourcesPill(rendered)
    expect(pill.textContent).toContain('(1)')
    await click(pill)

    const tree = rendered.querySelector('ul[role="list"]')!
    const row = Array.from(tree.children).find(li => li.textContent?.includes('Q3 planning') && !li.querySelector('ul'))
    const spawner = Array.from(tree.children).find(li => li.firstElementChild?.textContent?.includes('Lookup agent'))
    expect(row?.textContent).toContain('Q3 planning')
    expect(spawner?.querySelector('ul')?.textContent).toContain('Lookup gadget')
    expect(spawner?.querySelector('ul ul')?.textContent).toContain('Q3 planning')
  })

  it('groups connections reached through one spawner under a single branch', async () => {
    const spawnerPath = [[{ type: 'agentSpawner', id: 8, title: 'Lookup agent' } as const]]
    const rendered = await renderGadget(fakeOverseer({ requirements: [
      { ...DOC_REQUIREMENT, paths: spawnerPath },
      { ...CRM_REQUIREMENT, paths: spawnerPath },
    ] }))

    await click(resourcesPill(rendered))

    const tree = rendered.querySelector('ul[role="list"]')!
    const spawners = Array.from(tree.children)
      .filter(li => li.firstElementChild?.textContent?.includes('Lookup agent'))
    expect(spawners).toHaveLength(1)
    expect(Array.from(spawners[0].querySelectorAll('li'), li => li.textContent))
      .toEqual([expect.stringContaining('Q3 planning'), expect.stringContaining('Pipeline dashboard')])
  })

  it('lists the admin connection as opening only for deployment admins, with no account to verify', async () => {
    const rendered = await render(fakeOverseer({ requirements: [
      DOC_REQUIREMENT,
      { gatekeeperId: 9, vendorId: ADMIN_CONNECTION_ID, resourceTitle: 'Deployment admin' },
    ] }))

    const pill = resourcesPill(rendered)
    expect(pill.textContent).toContain('(2)')
    await click(pill)

    const rows = Array.from(rendered.querySelectorAll('ul[role="list"] > li'), li => li.textContent)
    expect(rows).toEqual([
      expect.stringContaining('Q3 planning'),
      // Removable like any connection the owner added.
      'Deployment adminOnly deployment admins can open what you shareDelete connection',
    ])
  })

  describe('deleting workspace connections', () => {
    const WORKSPACE_TARGET: ShareTarget = { kind: 'workspace' }

    async function openResources(target: ShareTarget,
      requirements = [DOC_REQUIREMENT, CRM_REQUIREMENT], removeFailure?: Error,
      chatsUsing?: Pick<AiChatMetadata, 'id' | 'title'>[]) {
      const server = connections(removeFailure, chatsUsing)
      const rendered = await render(fakeOverseer({
        // A fresh array each call, as from the real RPC, so a refresh changes `requirements`.
        listObserverRequirements: async () => [...requirements],
        getGatekeeperById: server.getGatekeeperById,
        deleteChat: server.deleteChat,
      }), fakeAuthenticatedApi(), METADATA, { target })
      await click(resourcesPill(rendered))
      return { rendered, removed: server.removed, deletedChats: server.deletedChats }
    }

    it('deletes a connection no chat read through only once confirmed', async () => {
      const { rendered, removed } = await openResources(WORKSPACE_TARGET)

      await click(button(rendered, 'Delete Q3 planning from workspace'))
      expect(removed).toEqual([])
      await click(button(rendered, 'Delete'))

      expect(removed).toEqual([7])
    })

    it('lists the chats that read through a connection to be deleted first, deleting nothing', async () => {
      const { rendered, removed, deletedChats } = await openResources(
        WORKSPACE_TARGET, undefined, undefined, [{ id: 1, title: 'Quarterly review' }])

      await click(button(rendered, 'Delete Q3 planning from workspace'))

      expect(rendered.textContent).toContain('Can’t delete Q3 planning yet')
      expect(rendered.textContent).toContain('This chat contains data from it. Delete it first, then delete the connection.')
      expect(button(rendered, 'Delete Quarterly review')).toBeTruthy()
      expect([...rendered.querySelectorAll('button')].some(b => b.textContent === 'Delete')).toBe(false)
      await click(button(rendered, 'Cancel'))

      expect([deletedChats, removed]).toEqual([[], []])
      expect(navigate).not.toHaveBeenCalled()
      expect(button(rendered, 'Delete Q3 planning from workspace').getAttribute('aria-expanded')).toBe('false')
    })

    it('keeps a connection when the confirmation is cancelled', async () => {
      const { rendered, removed } = await openResources(WORKSPACE_TARGET)

      await click(button(rendered, 'Delete Q3 planning from workspace'))
      await click(button(rendered, 'Cancel'))

      expect(removed).toEqual([])
      expect(button(rendered, 'Delete Q3 planning from workspace')).toBeTruthy()
    })

    it('keeps the confirmation open and the other rows usable when deletion fails', async () => {
      toastAdd.mockClear()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { rendered, removed } = await openResources(WORKSPACE_TARGET, undefined, new Error('Connection is busy.'))

      await click(button(rendered, 'Delete Q3 planning from workspace'))
      await click(button(rendered, 'Delete'))

      expect(removed).toEqual([])
      expect(toastAdd).toHaveBeenCalledWith({ title: 'Connection is busy.', variant: 'error' })
      expect(button(rendered, 'Delete').disabled).toBe(false)
      expect(button(rendered, 'Delete Pipeline dashboard from workspace').disabled).toBe(false)
    })

    it('offers no deletion for an ambient connection', async () => {
      const { rendered } = await openResources(WORKSPACE_TARGET,
        [DOC_REQUIREMENT, { ...CRM_REQUIREMENT, ambient: true }])

      expect(button(rendered, 'Pipeline dashboard can’t be deleted')).toBeTruthy()
      expect(rendered.querySelector('button[aria-label="Delete Pipeline dashboard from workspace"]')).toBeNull()
    })

    it('offers no deletion when sharing one gadget', async () => {
      const { rendered } = await openResources(GADGET_TARGET)

      expect(rendered.querySelector('button[aria-label^="Delete "]')).toBeNull()
    })
  })

  it('shows no protected resources pill when recipients have nothing to verify', async () => {
    const rendered = await render(fakeOverseer())

    expect(rendered.textContent).not.toContain('Protected resources')
  })

  it('degrades quietly when the requirements lookup fails', async () => {
    const rendered = await render(fakeOverseer({
      listObserverRequirements: async () => { throw new Error('offline') },
    }))

    expect(rendered.textContent).toContain('People with access')
    await click(resourcesPill(rendered))
    expect(rendered.textContent).toContain('Couldn’t check')
  })

  it('refreshes requirements when the modal regains focus', async () => {
    const listObserverRequirements = vi.fn<Overseer['listObserverRequirements']>(async () => [])
    await render(fakeOverseer({ listObserverRequirements }))
    expect(listObserverRequirements.mock.calls).toEqual([['workspace']])

    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
    })

    expect(listObserverRequirements.mock.calls).toEqual([['workspace'], ['workspace']])
  })

  it('keeps sharing controls live when the workspace has read restricted data', async () => {
    const restrictedMetadata = {
      ...METADATA, containsRestrictedData: true,
    } as WorkspaceMetadata
    const rendered = await render(fakeOverseer({
      collaborators: [{
        profile: { type: 'user', id: 'ada@cloudflare.com', name: 'Ada' },
        access: { role: 'build' },
        addedBy: [],
      }],
    }), fakeAuthenticatedApi(), restrictedMetadata)

    // The inline warning replaces the old full-panel "can't be shared" wall: the server allows
    // sharing after containsRestrictedData is set (refusing only unverifiable producers), so the modal
    // must warn rather than block.
    expect(rendered.textContent).toContain('This workspace has read sensitive data')
    expect(rendered.textContent).not.toContain('This workspace can’t be shared')
    // The warning states the guarantee the server actually makes: recipients verify their own
    // access to the connections in scope (the panel below lists them), and output the
    // workspace has already persisted is readable by anyone who can open it. It must not claim
    // invitees are verified against "the same data" -- never-bound and since-removed producers
    // fall outside that check.
    expect(rendered.textContent).toContain('verify their own access')
    expect(rendered.textContent).not.toContain('the same data')

    // Every management affordance stays reachable: the people list with removal, general access,
    // and the invite composer.
    expect(rendered.textContent).toContain('People with access')
    expect(button(rendered, 'Remove Ada').disabled).toBe(false)
    expect(button(rendered, 'Anyone with link: Requires invite').disabled).toBe(false)
    const usernameInput =
      rendered.querySelector<HTMLInputElement>('input[aria-label="Search people"]')!
    expect(usernameInput.disabled).toBe(false)
    await typeDirectorySearch(rendered, 'ada')
    const option = rendered.querySelector<HTMLButtonElement>('[role="option"]')
    if (!option) throw new Error('Expected a directory search result.')
    await click(option)
    expect(button(rendered, 'Invite').disabled).toBe(false)
  })

  it('drops general access but keeps direct invites once the workspace is owner-invites-only', async () => {
    const ownerInvitesOnlyMetadata = {
      ...METADATA, containsRestrictedData: true, ownerInvitesOnly: true,
    } as WorkspaceMetadata
    const rendered = await render(fakeOverseer({
      requirements: [CRM_REQUIREMENT],
    }), fakeAuthenticatedApi(), ownerInvitesOnlyMetadata)

    expect(rendered.textContent).toContain('doesn’t allow share links')
    expect(rendered.textContent).toContain('People you add can create chats and edit gadgets.')
    expect(rendered.textContent).not.toContain('invite other users')
    expect(rendered.textContent).not.toContain('This workspace has read sensitive data')
    // The link restriction adds to the restricted-data caveats rather than replacing them.
    expect(rendered.textContent).toContain('verify their own access')
    expect(rendered.textContent).toContain('already saved is visible to everyone who can')

    // No link admits anyone, so the card that says so takes general access's place.
    expect(generalAccess(rendered)).toBeUndefined()
    expect(rendered.querySelector('[role="note"][aria-label="Share links are off"]')?.textContent)
      .toContain('Add each person directly')

    // The owner still invites people directly, and sees what they will be asked to verify.
    expect(rendered.querySelector('input[aria-label="Search people"]')).not.toBeNull()
    expect(resourcesPill(rendered).textContent).toContain('(1)')
    await invite(rendered, 'ada')
    expect(rendered.textContent).toContain('Added Ada')
  })

  it('hides the invite box from collaborators once the workspace is owner-invites-only', async () => {
    const ownerInvitesOnlyMetadata = {
      ...METADATA,
      ownerInvitesOnly: true,
      owner: { type: 'user', id: 'owner@cloudflare.com', name: 'Owner' },
    } as WorkspaceMetadata
    const rendered = await render(fakeOverseer({
      requirements: [CRM_REQUIREMENT],
    }), fakeAuthenticatedApi(), ownerInvitesOnlyMetadata)

    expect(rendered.textContent).toContain('Only the owner can add people')
    expect(rendered.textContent).not.toContain('invite other users')
    expect(rendered.textContent).not.toContain('Invite people')
    expect(rendered.querySelector('input[aria-label="Search people"]')).toBeNull()
    expect(generalAccess(rendered)).toBeUndefined()
    expect(rendered.textContent).not.toContain('Protected resources')
    expect(rendered.textContent).toContain('People with access')
  })

  it('releases the results scroll lock when a live ownerInvitesOnly update stops a collaborator inviting', async () => {
    const collaboratorMetadata = {
      ...METADATA,
      owner: { type: 'user', id: 'owner@cloudflare.com', name: 'Owner' },
    } as WorkspaceMetadata
    const rendered = await render(fakeOverseer(), fakeAuthenticatedApi(), collaboratorMetadata)
    const body = () => rendered.querySelector<HTMLElement>('.chat-panel')!

    await typeDirectorySearch(rendered, 'ada')
    expect(rendered.querySelector('[role="listbox"]')).not.toBeNull()
    expect(body().classList).toContain('overflow-hidden')

    // Another session sets ownerInvitesOnly while the results are open: the search field goes
    // away without ever blurring, and the body must scroll again.
    await updateMetadata({ ...collaboratorMetadata, ownerInvitesOnly: true } as WorkspaceMetadata)
    expect(rendered.querySelector('input[aria-label="Search people"]')).toBeNull()
    expect(rendered.querySelector('[role="listbox"]')).toBeNull()
    expect(body().classList).toContain('overflow-y-auto')
    expect(body().classList).not.toContain('overflow-hidden')
  })

  it('replaces general access with the links-off card when a live update makes the workspace owner-invites-only', async () => {
    const rendered = await render(fakeOverseer({ linkPolicies: [policy('workspace', 'join')] }))
    expect(generalAccess(rendered)).toBe('Can join')

    // Another session reads data that disallows share links: the server turns every policy off.
    await updateMetadata({ ...METADATA, containsRestrictedData: true, ownerInvitesOnly: true } as WorkspaceMetadata)
    expect(generalAccess(rendered)).toBeUndefined()
    expect(rendered.textContent).not.toContain('Anyone with link')
    expect(rendered.querySelector('[role="note"][aria-label="Share links are off"]')).not.toBeNull()
  })

  it('surfaces the server’s refusal when sharing is no longer allowed', async () => {
    const restrictedMetadata = {
      ...METADATA, containsRestrictedData: true,
    } as WorkspaceMetadata
    const refusal =
      'This workspace can no longer be shared: it read sensitive data through a connection ' +
      'that has since been removed, so new collaborators can no longer be verified for ' +
      'access to that data.'
    const rendered = await render(fakeOverseer({
      addCollaborator: async () => { throw new Error(refusal) },
    }), fakeAuthenticatedApi(), restrictedMetadata)

    await invite(rendered, 'ada')

    // The attempt reaches the server and its refusal is shown verbatim on the person's chip. The
    // alert is the only readable copy of it, so it wraps rather than clipping to one line.
    expect(stagedNames(rendered)).toEqual(['Ada (ada@example.com)'])
    const alertLine = rendered.querySelector('[role="alert"] span')
    expect(alertLine?.textContent).toContain(`Ada (ada@example.com): ${refusal}`)
    expect(alertLine?.className).not.toContain('truncate')
    expect(toastAdd).not.toHaveBeenCalled()
  })

  describe('share targets', () => {
    const EVERYONE = [BUILD_MEMBER, GADGET_RECIPIENT, OTHER_GADGET_RECIPIENT]

    it('grants only the gadget from its dialog', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(
        async (userId, grant) => profileFor(userId, grant, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ addCollaborator }))

      await invite(rendered, 'ada')
      expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', { gadgetId: 0 })
    })

    it('lists workspace members, not gadget recipients, in the workspace dialog', async () => {
      const rendered = await render(fakeOverseer({ collaborators: EVERYONE }))

      const people = sectionFor(rendered, 'people-heading')
      const bea = personRow(people, 'Bea')
      expect(bea?.textContent).toContain('Member')
      expect(bea?.textContent).toContain('Invited by you')
      expect(bea?.querySelector('button[aria-label="Remove Bea"]')).not.toBeNull()
      expect(people.textContent).not.toContain('Members of this workspace')
      expect(personRow(people, 'Gus')).toBeNull()
      expect(personRow(people, 'Hal')).toBeNull()
      expect(rendered.textContent).not.toContain('Gus')
    })

    it('lists the gadget’s own recipients in its dialog', async () => {
      const rendered = await renderGadget(fakeOverseer({ collaborators: EVERYONE }))

      const people = sectionFor(rendered, 'people-heading')
      // Workspace members, the viewer and the owner among them, are summed up in one row.
      expect(people.textContent).toContain('Members of this workspace (you and 1 other)')
      expect(people.textContent).toContain('Can edit')
      expect(people.textContent).not.toContain('Created this workspace')
      const gus = personRow(people, 'Gus')
      expect(gus?.textContent).toContain('Can use')
      // Only the grant of this gadget counts; the link to gadget 1 is another dialog's business.
      expect(gus?.textContent).toContain('Invited by you')
      expect(gus?.textContent).not.toContain('Joined through link')
      expect(gus?.querySelector('button[aria-label="Remove Gus"]')).not.toBeNull()
      expect(personRow(people, 'Bea')).toBeNull()
      expect(personRow(people, 'Hal')).toBeNull()
    })

    it('removes only this gadget from a recipient in the gadget dialog', async () => {
      const removeCollaborator = vi.fn<Overseer['removeCollaborator']>(
        async () => [affected(GADGET_RECIPIENT, { role: 'use', gadgetIds: [1] })])
      const rendered = await renderGadget(fakeOverseer({ collaborators: [GADGET_RECIPIENT], removeCollaborator }))

      await click(button(rendered, 'Remove Gus'))
      expect(removeCollaborator).not.toHaveBeenCalled()
      await click(button(rendered, 'Remove'))

      expect(removeCollaborator).toHaveBeenCalledExactlyOnceWith('gus@example.com', [], 0)
      expect(toastAdd).toHaveBeenCalledWith({
        title: 'Removed their access to this gadget.',
        variant: 'success',
      })
    })

    it('removes a member from the whole workspace in the workspace dialog', async () => {
      const removeCollaborator = vi.fn<Overseer['removeCollaborator']>(async () => [affected(BUILD_MEMBER, null)])
      const rendered = await render(fakeOverseer({ collaborators: [BUILD_MEMBER], removeCollaborator }))

      await click(button(rendered, 'Remove Bea'))
      await click(button(rendered, 'Remove'))

      expect(removeCollaborator).toHaveBeenCalledExactlyOnceWith('bea@example.com', [], undefined)
      expect(toastAdd).toHaveBeenCalledWith({ title: 'Collaborator removed.', variant: 'success' })
    })

    it('lets a gadget recipient be found for the workspace but not a member', async () => {
      const searchUsers = vi.fn<NonNullable<AuthenticatedApiOverrides['searchUsers']>>(async () => [])
      const rendered = await render(fakeOverseer({ collaborators: EVERYONE }), fakeAuthenticatedApi({ searchUsers }))

      await typeDirectorySearch(rendered, 'x')
      expect(searchUsers).toHaveBeenCalledWith('x', [CURRENT_USER.id, 'bea@example.com'])
    })

    it('excludes everyone who already holds the gadget from its dialog’s search', async () => {
      const searchUsers = vi.fn<NonNullable<AuthenticatedApiOverrides['searchUsers']>>(async () => [])
      const rendered = await renderGadget(
        fakeOverseer({ collaborators: EVERYONE }), fakeAuthenticatedApi({ searchUsers }))

      await typeDirectorySearch(rendered, 'x')
      expect(searchUsers).toHaveBeenCalledWith('x', [CURRENT_USER.id, 'bea@example.com', 'gus@example.com'])
    })

    it('asks whom to keep before a removal that cascades, and keeps whoever is chosen', async () => {
      const ivy = collaborator('ivy@example.com', 'Ivy', { role: 'build' }, [invitedBy(BUILD_MEMBER.profile.id, 'workspace')])
      const previewRemoveCollaborator = vi.fn<Overseer['previewRemoveCollaborator']>(
        async () => [affected(BUILD_MEMBER, null), affected(ivy, null)])
      const removeCollaborator = vi.fn<Overseer['removeCollaborator']>(async () => [affected(BUILD_MEMBER, null)])
      const rendered = await render(fakeOverseer({
        collaborators: [BUILD_MEMBER, ivy], previewRemoveCollaborator, removeCollaborator,
      }))

      await click(button(rendered, 'Remove Bea'))
      expect(previewRemoveCollaborator).toHaveBeenCalledExactlyOnceWith('bea@example.com', undefined)
      const people = sectionFor(rendered, 'people-heading')
      expect(people.textContent).toContain('1 person’s access will change.')
      expect(removeCollaborator).not.toHaveBeenCalled()

      await click(people.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
      await click(button(people, 'Remove'))
      expect(removeCollaborator).toHaveBeenCalledExactlyOnceWith('bea@example.com', ['ivy@example.com'], undefined)
    })

    it('copies the workspace’s address by its url id, even with nobody else given access, once a session has said it', async () => {
      const [id, urlId] = ['9'.repeat(64), 'c0ffee'.padEnd(22, '0')]
      const rendered = await render(fakeOverseer(), undefined, { ...METADATA, id })

      // Its link policy admits no one by its id, so there is no link to copy until then.
      expect(footerCopyLink(rendered).disabled).toBe(true)
      await act(async () => rememberWorkspaceUrlId(id, urlId))
      expect(footerCopyLink(rendered).disabled).toBe(false)
      await click(footerCopyLink(rendered))
      expect(copyToClipboard).toHaveBeenLastCalledWith(`${window.location.origin}/workspace/${urlId}`)
    })

    it('copies the gadget’s page URL from its dialog', async () => {
      const rendered = await renderGadget(fakeOverseer({ linkPolicies: [policy({ gadgetId: 0 }, 'use')] }))

      await click(footerCopyLink(rendered))
      expect(copyToClipboard).toHaveBeenLastCalledWith(GADGET_URL)
    })
  })

  describe('general access', () => {
    it('starts requiring an invite, and lets anyone signed in with the link join once turned on', async () => {
      const linkPolicies: LinkPolicyInfo[] = []
      const previewSetLinkPolicy = vi.fn<Overseer['previewSetLinkPolicy']>(async () => [])
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => {
        linkPolicies.push(policy('workspace', 'join'))
        return []
      })
      const rendered = await render(fakeOverseer({ linkPolicies, previewSetLinkPolicy, setLinkPolicy }))

      expect(generalAccess(rendered)).toBe('Requires invite')
      expect(accessChoices(rendered, 'Anyone with link: ')).toEqual(['Requires invite', 'Can join'])
      expect(rendered.textContent).toContain('Signed in to Cloudflare OS')

      await chooseGeneralAccess(rendered, 'Can join')
      expect(previewSetLinkPolicy).toHaveBeenCalledWith('workspace', 'join')
      // Nobody narrows, so nobody is asked about.
      expect(setLinkPolicy).toHaveBeenCalledExactlyOnceWith('workspace', 'join', [], [])
      expect(generalAccess(rendered)).toBe('Can join')
    })

    it('offers a gadget live use or a view of its snapshot, and sets that gadget’s policy', async () => {
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => [])
      const rendered = await renderGadget(fakeOverseer({ setLinkPolicy }))

      expect(accessChoices(rendered, 'Anyone with link: ')).toEqual(['Requires invite', 'Can use', 'Can view'])
      await chooseGeneralAccess(rendered, 'Can view')
      expect(setLinkPolicy).toHaveBeenCalledExactlyOnceWith({ gadgetId: 0 }, 'view', [], [])
    })

    it('shows the workspace’s own policy, not a gadget’s', async () => {
      const rendered = await render(fakeOverseer({
        linkPolicies: [policy('workspace', 'join'), policy({ gadgetId: 0 }, 'view')],
      }))

      expect(generalAccess(rendered)).toBe('Can join')
    })

    it('asks whom to keep before turning off a link that admitted people', async () => {
      const joined = collaborator('jo@example.com', 'Jo', { role: 'build' }, [viaLink('workspace')])
      const previewSetLinkPolicy = vi.fn<Overseer['previewSetLinkPolicy']>(async () => [affected(joined, null)])
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => [])
      const rendered = await render(fakeOverseer({
        collaborators: [joined], linkPolicies: [policy('workspace', 'join')], previewSetLinkPolicy, setLinkPolicy,
      }))

      const people = sectionFor(rendered, 'people-heading')
      expect(personRow(people, 'Jo')?.textContent).toContain('Joined through link')

      await chooseGeneralAccess(rendered, 'Requires invite')
      expect(previewSetLinkPolicy).toHaveBeenCalledWith('workspace', null)
      expect(setLinkPolicy).not.toHaveBeenCalled()
      expect(people.textContent).toContain('1 person’s access will change.')

      await click(people.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
      await click(button(people, 'Turn off'))
      expect(setLinkPolicy).toHaveBeenCalledExactlyOnceWith('workspace', null, ['jo@example.com'], ['jo@example.com'])
    })

    it('says who keeps their access through someone kept, unchecked', async () => {
      const jo = collaborator('jo@example.com', 'Jo', { role: 'build' }, [viaLink('workspace')])
      const kit = collaborator('kit@example.com', 'Kit', { role: 'build' }, [invitedBy(jo.profile.id, 'workspace')])
      const lee = collaborator('lee@example.com', 'Lee', { role: 'build' }, [invitedBy(kit.profile.id, 'workspace')])
      // Jo gave Ned only a gadget, which keeps nothing of the workspace he joined through the link.
      const ned = collaborator('ned@example.com', 'Ned', { role: 'build' }, [
        invitedBy(jo.profile.id, { gadgetId: 0 }), viaLink('workspace'),
      ])
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => [])
      const rendered = await render(fakeOverseer({
        collaborators: [jo, kit, lee, ned], linkPolicies: [policy('workspace', 'join')], setLinkPolicy,
        // Lee is listed before Kit, through whom he keeps access.
        previewSetLinkPolicy: async () => [
          affected(lee, null), affected(jo, null), affected(kit, null),
          affected(ned, { role: 'use', gadgetIds: [0] }),
        ],
      }))
      const people = sectionFor(rendered, 'people-heading')
      const keepRow = (id: string) => [...people.querySelectorAll('label')]
        .find(label => label.textContent?.includes(id))!

      await chooseGeneralAccess(rendered, 'Requires invite')
      expect(people.textContent).not.toContain('Keeps access through')

      await click(keepRow('jo@example.com').querySelector('input')!)
      expect(keepRow('jo@example.com').textContent).not.toContain('Keeps access through')
      expect(keepRow('kit@example.com').textContent).toContain('Keeps access through Jo')
      expect(keepRow('lee@example.com').textContent).toContain('Keeps access through Kit')
      expect(keepRow('ned@example.com').textContent).not.toContain('Keeps access through')

      await click(button(people, 'Turn off'))
      expect(setLinkPolicy).toHaveBeenCalledExactlyOnceWith('workspace', null, ['jo@example.com'],
        ['lee@example.com', 'jo@example.com', 'kit@example.com', 'ned@example.com'])
    })

    it('asks before narrowing a gadget’s link to a view, keeping nobody unless chosen', async () => {
      const joined = collaborator('jo@example.com', 'Jo', { role: 'use', gadgetIds: [0] }, [viaLink({ gadgetId: 0 })])
      const previewSetLinkPolicy = vi.fn<Overseer['previewSetLinkPolicy']>(
        async () => [affected(joined, { role: 'use', gadgetIds: [0], viewOnly: [0] })])
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => [])
      const rendered = await renderGadget(fakeOverseer({
        collaborators: [joined], linkPolicies: [policy({ gadgetId: 0 }, 'use')], previewSetLinkPolicy, setLinkPolicy,
      }))

      await chooseGeneralAccess(rendered, 'Can view')
      const people = sectionFor(rendered, 'people-heading')
      expect(people.textContent).toContain('1 person’s access will change.')

      await click(button(people, 'Change'))
      // Jo was asked about, so the server narrows only whom the preview showed.
      expect(setLinkPolicy).toHaveBeenCalledExactlyOnceWith({ gadgetId: 0 }, 'view', [], ['jo@example.com'])
    })

    it('changes nothing when the change is cancelled', async () => {
      const joined = collaborator('jo@example.com', 'Jo', { role: 'build' }, [viaLink('workspace')])
      const setLinkPolicy = vi.fn<Overseer['setLinkPolicy']>(async () => [])
      const rendered = await render(fakeOverseer({
        collaborators: [joined], linkPolicies: [policy('workspace', 'join')], setLinkPolicy,
        previewSetLinkPolicy: async () => [affected(joined, null)],
      }))

      await chooseGeneralAccess(rendered, 'Requires invite')
      await click(button(sectionFor(rendered, 'people-heading'), 'Cancel'))
      expect(setLinkPolicy).not.toHaveBeenCalled()
      expect(generalAccess(rendered)).toBe('Can join')
    })

    it('surfaces a refused change and shows the policy as it stands', async () => {
      const refusal = 'This gadget can’t be shared.'
      const rendered = await renderGadget(fakeOverseer({
        setLinkPolicy: async () => { throw new Error(refusal) },
      }))

      await chooseGeneralAccess(rendered, 'Can use')
      expect(toastAdd).toHaveBeenCalledWith({ title: refusal, variant: 'error' })
      expect(generalAccess(rendered)).toBe('Requires invite')
    })

    it('offers no choice while the policy is being read, since it may already be off', async () => {
      const policies = deferred<LinkPolicyInfo[]>()
      const previewSetLinkPolicy = vi.fn<Overseer['previewSetLinkPolicy']>(async () => [])
      const rendered = await renderGadget(fakeOverseer({ listLinkPolicies: () => policies.promise, previewSetLinkPolicy }))

      expect(generalAccess(rendered)).toBe('Checking…')
      expect(button(rendered, 'Anyone with link: Checking…').disabled).toBe(true)
      expect(accessChoices(rendered, 'Anyone with link: ')).toEqual([])
      expect(rendered.textContent).toContain('Checking who the link lets in…')
      // The link is the gadget's page, whatever its policy.
      expect(footerCopyLink(rendered).disabled).toBe(false)

      await act(async () => policies.resolve([policy({ gadgetId: 0 }, 'use')]))
      expect(generalAccess(rendered)).toBe('Can use')
      await chooseGeneralAccess(rendered, 'Requires invite')
      expect(previewSetLinkPolicy).toHaveBeenCalledExactlyOnceWith({ gadgetId: 0 }, null)
    })

    it('says when the policy couldn’t be read, offering no choice until trying again reads it', async () => {
      const listLinkPolicies = vi.fn<Overseer['listLinkPolicies']>()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue([policy('workspace', 'join')])
      const rendered = await render(fakeOverseer({ listLinkPolicies }))

      expect(generalAccess(rendered)).toBe('Unknown')
      expect(button(rendered, 'Anyone with link: Unknown').disabled).toBe(true)
      expect(accessChoices(rendered, 'Anyone with link: ')).toEqual([])
      expect(rendered.textContent).toContain('Couldn’t check who the link lets in')

      await click(button(rendered, 'Try again'))
      expect(listLinkPolicies).toHaveBeenCalledTimes(2)
      expect(generalAccess(rendered)).toBe('Can join')
      expect(rendered.textContent).not.toContain('Try again')
    })
  })

  describe('share links', () => {
    const BEA: AiChatAuthorInfo = { type: 'user', id: 'bea@example.com', name: 'Bea' }
    const shareLink = (linkId: string, grant: ShareLinkInfo['grant'], note?: string): ShareLinkInfo =>
      ({ linkId, note, created: CREATED, createdBy: BEA, grant })
    const WORKSPACE_LINK = shareLink('ws-link', 'workspace', 'Team')
    // Gives the dialog's gadget (0) and another, as links made before single-gadget sharing did.
    const GADGETS_LINK = shareLink('gadgets-link', { gadgets: [{ id: 0, title: 'Itinerary' }, { id: 1, title: 'Budget' }] })
    const OTHER_GADGET_LINK = shareLink('other-link', { gadgets: [{ id: 1, title: 'Budget' }], mode: 'view' })

    const advancedPage = (rendered: HTMLElement) => sectionFor(rendered, 'share-links-heading')

    it('lets a collaborator copy and delete only the links they created', async () => {
      const metadata = { ...METADATA, owner: { type: 'user', id: 'owner@cloudflare.com', name: 'Olive' } } as WorkspaceMetadata
      const mine: ShareLinkInfo = { ...shareLink('mine', 'workspace', 'Mine'), createdBy: CURRENT_USER }
      const rendered = await render(fakeOverseer({ shareLinks: [WORKSPACE_LINK, mine] }), fakeAuthenticatedApi(), metadata)
      await click(button(rendered, 'Advanced settings'))

      const page = advancedPage(rendered)
      expect(page.textContent).toContain('Team')
      expect(page.querySelector('[aria-label="Copy Team"]')).toBeNull()
      expect(page.querySelector('[aria-label="Delete Team"]')).toBeNull()
      expect(button(page, 'Copy Mine').disabled).toBe(false)
      expect(button(page, 'Delete Mine').disabled).toBe(false)
    })

    it('offers no Advanced settings without a share link to what the dialog shares', async () => {
      const rendered = await render(fakeOverseer({ shareLinks: [GADGETS_LINK] }))
      expect(rendered.textContent).not.toContain('Advanced settings')
    })

    it('lists the share links that give the dialog’s gadget, and makes none', async () => {
      const rendered = await renderGadget(fakeOverseer({ shareLinks: [WORKSPACE_LINK, GADGETS_LINK, OTHER_GADGET_LINK] }))
      await click(button(rendered, 'Advanced settings'))
      const page = advancedPage(rendered)
      expect(page.textContent).toContain('Bea’s link')
      expect(page.textContent).toContain('Can use · 2 gadgets')
      // Copying or deleting it hands out or takes back every gadget it gives.
      expect(page.textContent).toContain('Gives Itinerary and Budget')
      expect(page.textContent).not.toContain('Team')
      expect(page.querySelectorAll('[aria-label^="Delete "]')).toHaveLength(1)
    })

    it('copies a share link with a key minted once, at the dialog’s page', async () => {
      const newShareLinkKey = vi.fn<Overseer['newShareLinkKey']>(async () => ({ key: 'k1' }))
      const rendered = await render(fakeOverseer({ shareLinks: [WORKSPACE_LINK], newShareLinkKey }))
      await click(button(rendered, 'Advanced settings'))

      await click(button(rendered, 'Copy Team'))
      await click(button(rendered, 'Copy Team'))
      expect(newShareLinkKey).toHaveBeenCalledExactlyOnceWith('ws-link')
      expect(copyToClipboard).toHaveBeenCalledTimes(2)
      expect(copyToClipboard).toHaveBeenLastCalledWith(`${WORKSPACE_URL}#share=k1`)
    })

    it('lists share links without copying them while share links are off', async () => {
      const rendered = await render(fakeOverseer({ shareLinks: [WORKSPACE_LINK] }), fakeAuthenticatedApi(),
        { ...METADATA, ownerInvitesOnly: true } as WorkspaceMetadata)
      await click(button(rendered, 'Advanced settings'))
      expect(advancedPage(rendered).querySelector('[aria-label="Copy Team"]')).toBeNull()
      expect(button(rendered, 'Delete Team').disabled).toBe(false)
    })

    it('asks whom to keep before deleting a share link, and closes the page with its last link', async () => {
      const joined = collaborator('jo@example.com', 'Jo', { role: 'build' }, [])
      const shareLinks = [WORKSPACE_LINK]
      const previewRevokeShareLink = vi.fn<Overseer['previewRevokeShareLink']>(async () => [affected(joined, null)])
      const revokeShareLink = vi.fn<Overseer['revokeShareLink']>(async () => {
        shareLinks.length = 0
        return []
      })
      const rendered = await render(fakeOverseer({ shareLinks, previewRevokeShareLink, revokeShareLink }))
      await click(button(rendered, 'Advanced settings'))

      await click(button(rendered, 'Delete Team'))
      expect(previewRevokeShareLink).toHaveBeenCalledExactlyOnceWith('ws-link')
      const page = advancedPage(rendered)
      expect(page.textContent).toContain('1 person’s access will change.')
      expect(revokeShareLink).not.toHaveBeenCalled()

      await click(page.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
      await click(button(page, 'Delete'))
      expect(revokeShareLink).toHaveBeenCalledExactlyOnceWith('ws-link', ['jo@example.com'])
      expect(rendered.querySelector('#share-links-heading')).toBeNull()
      expect(rendered.textContent).not.toContain('Advanced settings')
      expect(document.activeElement).toBe(peopleInput(rendered))
    })
  })

  describe('people list', () => {
    const OWNER: AiChatAuthorInfo = { type: 'user', id: 'owner@cloudflare.com', name: 'Olive' }
    const COLLABORATOR_METADATA = { ...METADATA, owner: OWNER } as WorkspaceMetadata
    const MINE = collaborator('bea@example.com', 'Bea', { role: 'build' }, [invitedBy(CURRENT_USER.id, 'workspace')])
    const OWNERS = collaborator('ivy@example.com', 'Ivy', { role: 'build' }, [invitedBy(OWNER.id, 'workspace')])
    const LINKED = collaborator('lou@example.com', 'Lou', { role: 'build' }, [viaLink('workspace')])
    const ME = collaborator(CURRENT_USER.id, CURRENT_USER.name, { role: 'build' }, [invitedBy(OWNER.id, 'workspace')])

    it('lets a collaborator remove only the people they invited, saying how each got in', async () => {
      const rendered = await render(fakeOverseer({
        collaborators: [ME, OWNERS, MINE, LINKED], linkPolicies: [policy('workspace', 'join')],
      }), fakeAuthenticatedApi(), COLLABORATOR_METADATA)

      const people = sectionFor(rendered, 'people-heading')
      expect(rowsInOrder(people)).toEqual([
        'Dan (you)', 'Anyone with link', '---',
        'Olive', 'Ivy', 'Bea', 'Lou',
      ])
      expect(personRow(people, 'Bea')?.textContent).toContain('Invited by you')
      expect(personRow(people, 'Olive')?.textContent).toContain('Owner')
      expect(personRow(people, 'Ivy')?.textContent).toContain('Invited by Olive')
      expect(personRow(people, 'Dan (you)')?.textContent).toContain('Invited by Olive')
      expect(personRow(people, 'Lou')?.textContent).toContain('Joined through link')

      expect(people.querySelector('button[aria-label="Remove Bea"]')).not.toBeNull()
      for (const name of ['Ivy', 'Lou', 'Olive']) {
        expect(people.querySelector(`button[aria-label="Remove ${name}"]`)).toBeNull()
      }
      expect(personRow(people, 'Ivy')?.textContent).toContain('Member')
    })

    it('says who joined with a share link', async () => {
      const link: ShareLinkInfo = { linkId: 'k', created: CREATED, createdBy: MINE.profile, grant: 'workspace' }
      const keyed = collaborator('kit@example.com', 'Kit', { role: 'build' }, [viaShareKey('k', 'workspace')])
      const rendered = await render(fakeOverseer({ collaborators: [MINE, keyed], shareLinks: [link] }))

      expect(personRow(sectionFor(rendered, 'people-heading'), 'Kit')?.textContent).toContain('Joined with Bea’s link')
    })

    it('says both ways someone holds the workspace', async () => {
      const both = collaborator('jo@example.com', 'Jo', { role: 'build' }, [
        invitedBy(MINE.profile.id, 'workspace'), viaLink('workspace'),
      ])
      const rendered = await render(fakeOverseer({
        collaborators: [MINE, both], linkPolicies: [policy('workspace', 'join')],
      }))

      expect(personRow(sectionFor(rendered, 'people-heading'), 'Jo')?.textContent)
        .toContain('Invited by Bea · Joined through link')
    })
  })

  describe('gadget view access', () => {
    const VIEW_GRANT: CollaboratorGrant = { gadgetId: 0, mode: 'view' }
    const VIEWER = collaborator('vi@example.com', 'Vi', { role: 'use', gadgetIds: [0], viewOnly: [0] }, [
      invitedBy(CURRENT_USER.id, VIEW_GRANT),
    ])

    const mailbox = { ...DOC_REQUIREMENT, resourceTitle: 'Inbox', resourceTypeId: 'gmail', resourceUrl: 'https://mail.google.com/' }
    const google = {
      id: 'google',
      description: { displayName: 'Google', color: '#4285f4', url: 'https://google.com', tagline: '', description: '' },
      supportedResources: [{ id: 'gmail', title: 'Mailbox', description: '', urlPattern: 'https://mail.google.com/*', ownerOnly: true }],
    }

    it('allows staging while requirements load but never sends the batch on settlement', async () => {
      const requirements = deferred<ObserverBindingNeed[]>()
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (id, grant) => profileFor(id, grant, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ addCollaborator, listObserverRequirements: () => requirements.promise }))
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(button(rendered, 'Invite').disabled).toBe(true)
      await pressKey(peopleInput(rendered), 'Enter')
      await act(async () => requirements.resolve([]))
      expect(addCollaborator).not.toHaveBeenCalled()
      expect(button(rendered, 'Invite').disabled).toBe(false)
    })

    it('waits for refreshed requirements before sending a staged live invite', async () => {
      const refresh = deferred<ObserverBindingNeed[]>()
      const listObserverRequirements = vi.fn<Overseer['listObserverRequirements']>(() => refresh.promise).mockResolvedValueOnce([])
      const addCollaborator = vi.fn<Overseer['addCollaborator']>()
      const rendered = await renderGadget(fakeOverseer({ listObserverRequirements, addCollaborator }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }))
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(button(rendered, 'Invite').disabled).toBe(false)
      await act(async () => { window.dispatchEvent(new Event('focus')) })
      expect(button(rendered, 'Invite').disabled).toBe(true)
      await pressKey(peopleInput(rendered), 'Enter')
      await act(async () => refresh.resolve([mailbox]))
      expect(addCollaborator).not.toHaveBeenCalled()
      expect(button(rendered, 'Share anyway').disabled).toBe(false)
    })

    it('waits for vendors and confirms only one live share at a time', async () => {
      const vendors = deferred<typeof google[]>()
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (id, grant) => profileFor(id, grant, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ collaborators: [VIEWER], requirements: [mailbox], addCollaborator }),
        fakeAuthenticatedApi({ listGatekeeperVendors: () => vendors.promise }))
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(button(rendered, 'Invite').disabled).toBe(true)
      await chooseAccess(rendered, 'Vi: ', 'Can use')
      await act(async () => vendors.resolve([google]))
      expect(button(rendered, 'Share anyway')).toBeDefined()
      await chooseAccess(rendered, 'Vi: ', 'Can use')
      expect(rendered.textContent).not.toContain('Share anyway')
      await click(button(rendered, 'Keep view only'))
      expect(addCollaborator).not.toHaveBeenCalled()
      await click(button(rendered, 'Share view only'))
      expect(addCollaborator).toHaveBeenCalledExactlyOnceWith('ada@example.com', VIEW_GRANT)
    })

    it('skips the owner-only warning when inviting with Can view', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (id, grant) => profileFor(id, grant, 'Ada'))
      const rendered = await renderGadget(
        fakeOverseer({ requirements: [mailbox], addCollaborator }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )
      await chooseAccess(rendered, 'Invite access: ', 'Can view')
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(rendered.textContent).not.toContain('Share anyway')
      expect(button(rendered, 'Invite').disabled).toBe(false)
      await click(button(rendered, 'Invite'))
      expect(addCollaborator).toHaveBeenCalledExactlyOnceWith('ada@example.com', VIEW_GRANT)
    })

    it('commits live access on Share anyway and Upgrade anyway', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (id, grant) => profileFor(id, grant, 'Ada'))
      const changeCollaboratorAccess = vi.fn<Overseer['changeCollaboratorAccess']>(async () => [])
      const rendered = await renderGadget(
        fakeOverseer({ collaborators: [VIEWER], requirements: [mailbox], addCollaborator, changeCollaboratorAccess }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      await click(button(rendered, 'Share anyway'))
      expect(addCollaborator).toHaveBeenLastCalledWith('ada@example.com', { gadgetId: 0 })

      await chooseAccess(rendered, 'Vi: ', 'Can use')
      expect(changeCollaboratorAccess).not.toHaveBeenCalled()
      await click(button(rendered, 'Upgrade anyway'))
      expect(changeCollaboratorAccess).toHaveBeenCalledExactlyOnceWith('vi@example.com', 0, 'use')
    })

    it('stages an unstaged recipient on Invite click instead of bypassing the owner-only warning', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>()
      const rendered = await renderGadget(
        fakeOverseer({ requirements: [mailbox], addCollaborator }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )
      await typeDirectorySearch(rendered, 'ada')
      await click(button(rendered, 'Invite'))
      expect(addCollaborator).not.toHaveBeenCalled()
      expect(button(rendered, 'Share anyway')).toBeDefined()
      expect(button(rendered, 'Invite').disabled).toBe(true)
    })

    it('uses Invite anyway without Share view only for workspace shares', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (id, grant) => profileFor(id, grant, 'Ada'))
      const rendered = await render(
        fakeOverseer({ requirements: [mailbox], addCollaborator }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(rendered.textContent).not.toContain('Share view only')
      await click(button(rendered, 'Invite anyway'))
      expect(addCollaborator).toHaveBeenCalledExactlyOnceWith('ada@example.com', 'workspace')
    })

    it('hides Share view only when snapshot sharing is disabled', async () => {
      const rendered = await renderGadget(
        fakeOverseer({ requirements: [mailbox] }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
        { snapshotSharingEnabled: false },
      )
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(rendered.textContent).not.toContain('Share view only')
      expect(button(rendered, 'Share anyway')).toBeDefined()
    })

    it('clears the owner-only warning after removing the private resource via Review resources', async () => {
      const server = connections()
      let reqs: ObserverBindingNeed[] = [mailbox]
      const rendered = await render(
        fakeOverseer({
          listObserverRequirements: async () => [...reqs],
          getGatekeeperById: ((id: number) => {
            const gk = server.getGatekeeperById(id) as unknown as { remove: () => Promise<void> }
            return { ...gk, remove: async () => { reqs = []; await gk.remove() } }
          }) as unknown as Overseer['getGatekeeperById'],
        }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )
      await typeDirectorySearch(rendered, 'ada')
      await pressKey(peopleInput(rendered), 'Enter')
      expect(button(rendered, 'Invite anyway')).toBeDefined()
      await click(button(rendered, 'Review'))
      await click(button(rendered, 'Delete Inbox from workspace'))
      await click(button(rendered, 'Delete'))
      expect(rendered.textContent).not.toContain('Invite anyway')
      expect(button(rendered, 'Invite').disabled).toBe(false)
    })

    it('sorts private connections first with deduplicated counts and keeps deletion focus in displayed order', async () => {
      const server = connections()
      const sharedDoc1: ObserverBindingNeed = {
        gatekeeperId: 10, vendorId: 'google', resourceTypeId: 'docs',
        resourceTitle: 'Q3 plan', resourceUrl: 'https://docs.google.com/d/q3',
      }
      const sharedDoc2: ObserverBindingNeed = {
        gatekeeperId: 11, vendorId: 'google', resourceTypeId: 'docs',
        resourceTitle: 'Q3 plan', resourceUrl: 'https://docs.google.com/d/q3',
      }
      const inbox1: ObserverBindingNeed = {
        gatekeeperId: 12, vendorId: 'google', resourceTypeId: 'gmail',
        resourceTitle: 'Primary inbox', resourceUrl: 'https://mail.google.com/mail/u/0/',
      }
      const inbox2: ObserverBindingNeed = {
        gatekeeperId: 13, vendorId: 'google', resourceTypeId: 'gmail',
        resourceTitle: 'Work inbox', resourceUrl: 'https://mail.google.com/mail/u/1/',
      }
      // Interleave private and non-private connections in original order.
      let reqs: ObserverBindingNeed[] = [inbox1, sharedDoc1, inbox2, sharedDoc2]
      const rendered = await render(
        fakeOverseer({
          listObserverRequirements: async () => [...reqs],
          getGatekeeperById: ((id: number) => {
            const gk = server.getGatekeeperById(id) as unknown as { remove: () => Promise<void> }
            return { ...gk, remove: async () => { reqs = reqs.filter(r => r.gatekeeperId !== id); await gk.remove() } }
          }) as unknown as Overseer['getGatekeeperById'],
        }),
        fakeAuthenticatedApi({ listGatekeeperVendors: async () => [google] }),
      )

      // 2 distinct private mailboxes + 1 distinct shared doc (2 bindings to same URL) = 3 total.
      expect(resourcesPill(rendered).textContent).toContain('(3)')
      await click(resourcesPill(rendered))

      const headings = [...rendered.querySelectorAll('h3:not(#people-heading)')].map(h => h.textContent?.trim())
      expect(headings).toEqual(['Private (2)', 'Other protected resources (1)'])
      const order = [...rendered.querySelectorAll('li[data-gatekeeper-id]')].map(li => Number(li.getAttribute('data-gatekeeper-id')))
      expect(order).toEqual([12, 13, 10, 11])

      // Deleting the first private row focuses the next displayed row (the second private row, 13), not original-order neighbor 10.
      const firstDelete = button(rendered, 'Delete Primary inbox from workspace')
      firstDelete.focus()
      await click(firstDelete)
      await click(button(rendered, 'Delete'))
      expect(document.activeElement).toBe(button(rendered, 'Delete Work inbox from workspace'))

      // Deleting the last private row removes the Private section without losing focus on the remaining row (10).
      await click(button(rendered, 'Delete Work inbox from workspace'))
      await click(button(rendered, 'Delete'))
      expect([...rendered.querySelectorAll('h3:not(#people-heading)')]).toEqual([])
      expect(document.activeElement).toBe(
        rendered.querySelector('li[data-gatekeeper-id="10"] button[data-resource-control]'),
      )
    })

    it('invites people to view only the snapshot when the composer says Can view', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (userId, grant) => profileFor(userId, grant, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ addCollaborator }))

      await chooseAccess(rendered, 'Invite access: ', 'Can view')
      await invite(rendered, 'ada')
      expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', VIEW_GRANT)
    })

    it('says when a view invite leaves someone the full gadget, which a share never narrows', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async userId => profileFor(userId, { gadgetId: 0 }, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ addCollaborator }))

      await chooseAccess(rendered, 'Invite access: ', 'Can view')
      await invite(rendered, 'ada')
      expect(toastAdd).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Ada can still use this gadget: a share never reduces anyone’s access.',
      }))
    })

    it('narrows someone to a view with one access change', async () => {
      const changeCollaboratorAccess = vi.fn<Overseer['changeCollaboratorAccess']>(
        async () => [affected(GADGET_RECIPIENT, { role: 'use', gadgetIds: [0, 1], viewOnly: [0] })])
      const removeCollaborator = vi.fn<Overseer['removeCollaborator']>(async () => [])
      const rendered = await renderGadget(fakeOverseer({
        collaborators: [GADGET_RECIPIENT], changeCollaboratorAccess, removeCollaborator,
      }))

      await chooseAccess(rendered, 'Gus: ', 'Can view')
      expect(changeCollaboratorAccess).toHaveBeenCalledExactlyOnceWith(GADGET_RECIPIENT.profile.id, 0, 'view')
      expect(removeCollaborator).not.toHaveBeenCalled()
      expect(toastAdd).toHaveBeenCalledWith({ title: 'Gus can view this gadget.', variant: 'success' })
    })

    it('says the link still gives live use when narrowing someone while it gives use', async () => {
      const changeCollaboratorAccess = vi.fn<Overseer['changeCollaboratorAccess']>(
        async () => [affected(GADGET_RECIPIENT, { role: 'use', gadgetIds: [0, 1], viewOnly: [0] })])
      const rendered = await renderGadget(fakeOverseer({
        collaborators: [GADGET_RECIPIENT], linkPolicies: [policy({ gadgetId: 0 }, 'use')], changeCollaboratorAccess,
      }))

      await chooseAccess(rendered, 'Gus: ', 'Can view')
      expect(changeCollaboratorAccess).toHaveBeenCalledExactlyOnceWith(GADGET_RECIPIENT.profile.id, 0, 'view')
      expect(toastAdd).toHaveBeenCalledWith({ title: expect.stringContaining('by opening its link'), variant: 'info' })
      expect(toastAdd).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'success' }))
    })

    it('gives a viewer the full gadget with one access change', async () => {
      const changeCollaboratorAccess = vi.fn<Overseer['changeCollaboratorAccess']>(async () => [])
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (userId, grant) => profileFor(userId, grant, 'Vi'))
      const rendered = await renderGadget(fakeOverseer({ collaborators: [VIEWER], changeCollaboratorAccess, addCollaborator }))

      const people = sectionFor(rendered, 'people-heading')
      expect(people.querySelector('button[aria-label="Vi: Can view"]')).not.toBeNull()
      await chooseAccess(rendered, 'Vi: ', 'Can use')
      expect(changeCollaboratorAccess).toHaveBeenCalledExactlyOnceWith(VIEWER.profile.id, 0, 'use')
      expect(addCollaborator).not.toHaveBeenCalled()
    })

    it('lets a collaborator change nobody\'s access, only remove them, once the workspace is owner-invites-only', async () => {
      const metadata = {
        ...METADATA, ownerInvitesOnly: true, owner: { type: 'user', id: 'owner@cloudflare.com', name: 'Olive' },
      } as WorkspaceMetadata
      const rendered = await render(fakeOverseer({ collaborators: [VIEWER, GADGET_RECIPIENT] }),
        fakeAuthenticatedApi(), metadata, { target: GADGET_TARGET })

      expect(accessChoices(rendered, 'Vi: ')).toEqual([])
      expect(accessChoices(rendered, 'Gus: ')).toEqual([])
      expect(button(rendered, 'Remove Gus').disabled).toBe(false)
    })

    it('lets a collaborator give anyone the full gadget but narrow only whom they invited', async () => {
      const owner: AiChatAuthorInfo = { type: 'user', id: 'owner@cloudflare.com', name: 'Olive' }
      const othersViewer = collaborator('vi@example.com', 'Vi', { role: 'use', gadgetIds: [0], viewOnly: [0] }, [
        invitedBy(owner.id, VIEW_GRANT),
      ])
      const othersUser = collaborator('ola@example.com', 'Ola', { role: 'use', gadgetIds: [0] }, [
        invitedBy(owner.id, { gadgetId: 0 }),
      ])
      const rendered = await render(fakeOverseer({ collaborators: [othersViewer, othersUser, GADGET_RECIPIENT] }),
        fakeAuthenticatedApi(), { ...METADATA, owner } as WorkspaceMetadata, { target: GADGET_TARGET })

      expect(accessChoice(rendered, 'Vi: ', 'Can use').disabled).toBe(false)
      expect(rendered.querySelector('button[aria-label="Remove Vi"]')).toBeNull()
      expect(rendered.querySelector('button[aria-label^="Ola: "]')).toBeNull()
      expect(accessChoice(rendered, 'Gus: ', 'Can view').disabled).toBe(false)
    })

    const snapshotCard = (rendered: HTMLElement) => [...rendered.querySelectorAll('button')]
      .find(candidate => candidate.textContent?.startsWith('Viewers can see a snapshot'))

    it('offers the snapshot page for an old view link only while its creator can still share', async () => {
      const bea = collaborator('bea@example.com', 'Bea', { role: 'build' }, [invitedBy(CURRENT_USER.id, 'workspace')])
      const viewLink: ShareLinkInfo = {
        linkId: 'view-link', created: CREATED, createdBy: bea.profile,
        grant: { gadgets: [{ id: 0, title: 'Itinerary' }], mode: 'view' },
      }
      expect(snapshotCard(await renderGadget(fakeOverseer({ collaborators: [bea], shareLinks: [viewLink] })))).toBeDefined()
      act(() => root?.unmount())
      container?.remove()
      // Bea lost access, so her link stays listed but admits nobody.
      expect(snapshotCard(await renderGadget(fakeOverseer({ shareLinks: [viewLink] })))).toBeUndefined()
    })

    it('offers the snapshot page only once someone may open the snapshot', async () => {
      expect(snapshotCard(await renderGadget(fakeOverseer()))).toBeUndefined()
      act(() => root?.unmount())
      container?.remove()
      expect(snapshotCard(await renderGadget(fakeOverseer({ collaborators: [VIEWER] })))).toBeDefined()
      act(() => root?.unmount())
      container?.remove()
      expect(snapshotCard(await renderGadget(fakeOverseer({
        linkPolicies: [policy({ gadgetId: 0 }, 'view')],
      })))).toBeDefined()
      act(() => root?.unmount())
      container?.remove()
      // People who can use it open it live or not at all, so protected resources alone offer none.
      expect(snapshotCard(await renderGadget(fakeOverseer({ requirements: [DOC_REQUIREMENT] })))).toBeUndefined()
    })

    it('shares only for use while the deployment forbids views, leaving existing views to upgrade', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (userId, grant) => profileFor(userId, grant, 'Ada'))
      const rendered = await renderGadget(
        fakeOverseer({
          collaborators: [VIEWER, GADGET_RECIPIENT], linkPolicies: [policy({ gadgetId: 0 }, 'view')], addCollaborator,
        }),
        undefined, { snapshotSharingEnabled: false })

      expect(rendered.querySelector('button[aria-label^="Invite access: "]')).toBeNull()
      await invite(rendered, 'ada')
      expect(addCollaborator).toHaveBeenCalledWith('ada@example.com', { gadgetId: 0 })
      // Nobody can be narrowed to a view, but a viewer can still be given the full gadget.
      expect(accessChoices(rendered, 'Gus: ')).toEqual([])
      expect(accessChoices(rendered, 'Vi: ')).toEqual(['Can use'])
      expect(generalAccess(rendered)).toBe('Can view')
      expect(accessChoices(rendered, 'Anyone with link: ')).toEqual(['Requires invite', 'Can use'])
      expect(snapshotCard(rendered)).toBeUndefined()

      await click(footerCopyLink(rendered))
      expect(copyToClipboard).toHaveBeenCalledWith(GADGET_URL)
    })

    it('sends no view share drafted before views were forbidden until live use is chosen', async () => {
      const addCollaborator = vi.fn<Overseer['addCollaborator']>(async (userId, grant) => profileFor(userId, grant, 'Ada'))
      const rendered = await renderGadget(fakeOverseer({ addCollaborator }))
      await chooseAccess(rendered, 'Invite access: ', 'Can view')

      await setSnapshotSharing(false)
      await invite(rendered, 'ada')
      expect(addCollaborator).not.toHaveBeenCalled()
      expect(button(rendered, 'Invite').disabled).toBe(true)
      await chooseAccess(rendered, 'Invite access: ', 'Can use')
      await click(button(rendered, 'Invite'))
      expect(addCollaborator).toHaveBeenCalledExactlyOnceWith('ada@example.com', { gadgetId: 0 })
    })

    describe('asking the agent to fix the snapshot', () => {
      const SONNET: AiChatAuthorInfo = { type: 'agent', id: 'sonnet', name: 'Sonnet' }
      const openSnapshotPage = async (overseer: RpcStub<Overseer>) => {
        const rendered = await renderGadget(overseer)
        await click(snapshotCard(rendered)!)
        return rendered
      }

      afterEach(() => localStorage.clear())

      it('starts the chat on an agent even when the user last chose none', async () => {
        localStorage.setItem(`lastSelectedModel:${CURRENT_USER.id}`, NO_AGENT_OPTION_VALUE)
        // The chat starts in the mode the user prefers, as one they start themselves does.
        localStorage.setItem(`lastChatMode:${CURRENT_USER.id}`, 'review')
        const newChat = vi.fn<Overseer['newChat']>(async () => 4)
        const rendered = await openSnapshotPage(fakeOverseer({
          collaborators: [VIEWER], listModels: async () => [SONNET], newChat,
        }))
        await click(button(rendered, 'Ask agent to fix'))
        expect(newChat).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('"Itinerary"'), 'sonnet', 'review')
      })

      it('says so, starting no chat, when no model is available', async () => {
        const newChat = vi.fn<Overseer['newChat']>(async () => 4)
        const rendered = await openSnapshotPage(fakeOverseer({ collaborators: [VIEWER], newChat }))
        await click(button(rendered, 'Ask agent to fix'))
        expect(newChat).not.toHaveBeenCalled()
        expect(toastAdd).toHaveBeenCalledWith({
          title: 'No AI models are available to fix the gadget.', variant: 'error',
        })
      })
    })
  })
})
