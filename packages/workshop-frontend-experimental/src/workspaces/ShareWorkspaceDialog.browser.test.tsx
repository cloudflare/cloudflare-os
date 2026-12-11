/* eslint-disable react/react-in-jsx-scope */
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { TooltipProvider } from '@cloudflare/kumo'
import type {
  AiChatAuthorInfo,
  CollaboratorInfo,
  GatekeeperVendorInfo,
  ObserverBindingNeed,
  PreflightShareResult,
  WorkspaceMetadata,
} from '@gadgets/workshop-shared/api'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import type { SharingOverseer } from './SharingSession'
import { ShareWorkspaceDialog } from './ShareWorkspaceDialog'
import '@/styles.css'

const OWNER: AiChatAuthorInfo = { type: 'user', id: 'dan@cloudflare.com', name: 'Dan' }
const BEA: CollaboratorInfo = {
  profile: { type: 'user', id: 'bea@cloudflare.com', name: 'Bea' },
  addedBy: [{ type: 'user', sharer: OWNER.id, created: new Date(0), role: 'build' }],
  access: { role: 'build' },
}

const VENDORS: GatekeeperVendorInfo[] = [
  {
    id: 'google',
    description: { displayName: 'Google', color: '#4285F4', url: 'https://google.com', tagline: '', description: '' },
    supportedResources: [],
  },
  {
    id: 'salesforce',
    description: { displayName: 'Salesforce', color: '#00A1E0', url: 'https://salesforce.com', tagline: '', description: '' },
    supportedResources: [],
  },
  {
    id: 'slack',
    description: { displayName: 'Slack', color: '#4A154B', url: 'https://slack.com', tagline: '', description: '' },
    supportedResources: [],
  },
]

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  root?.unmount()
  container?.remove()
})

function renderDialog(
  requirements: ObserverBindingNeed[],
  preflightShare: (emails: string[]) => Promise<PreflightShareResult>,
  gadget?: { id: number; title: string },
) {
  const overseer: SharingOverseer = {
    getMetadata: async () => ({
      id: 'trip-planner',
      title: 'Trip planner',
      owner: OWNER,
      containsRestrictedData: false,
      ownerInvitesOnly: false,
    } as unknown as WorkspaceMetadata),
    listCollaborators: async () => [BEA],
    listObserverRequirements: async () => requirements,
    preflightShare: async (emails) => preflightShare(emails),
    addCollaborator: async () => null,
    previewRemoveCollaborator: async () => [],
    removeCollaborator: async () => [],
    listShareLinks: async () => [],
    createShareLink: async () => { throw new Error('unused') },
    newShareLinkKey: async () => ({ key: '' }),
    revokeShareLink: async () => [],
    previewRevokeShareLink: async () => [],
    changeDefaultShareLink: async () => ({ key: '', linkId: '', affected: [] }),
    onRpcBroken: () => {},
    [Symbol.dispose]: () => {},
  }

  const session = {
    api: {
      openWorkspace: () => overseer,
      listGatekeeperVendors: async () => VENDORS,
      getAvatar: async () => null,
    },
    user: OWNER,
    reconnecting: false,
  } as unknown as ApiSession

  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  flushSync(() => {
    root!.render(
      <TooltipProvider>
        <ApiContext.Provider value={session}>
          <ShareWorkspaceDialog
            workspaceId="trip-planner"
            title="Trip planner"
            gadget={gadget}
            page="https://cfos.test/w/trip-planner"
            open
            onOpenChange={() => {}}
          />
        </ApiContext.Provider>
      </TooltipProvider>,
    )
  })
}

it('renders advisory preflight blocked and unverifiable states in ShareWorkspaceDialog', async () => {
  await page.viewport(960, 760)
  renderDialog(
    [
      { gatekeeperId: 1, vendorId: 'google', resourceTitle: 'Gmail (dan@cloudflare.com)' },
      { gatekeeperId: 2, vendorId: 'google', resourceTitle: 'Q3 Product Roadmap' },
      { gatekeeperId: 8, vendorId: 'salesforce', resourceTitle: 'Pipeline dashboard' },
    ],
    async (emails) => {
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
    { id: 7, title: 'Pipeline dashboard' },
  )

  const input = page.getByPlaceholder('Username or email')
  await userEvent.fill(input, 'sam@cloudflare.com')

  await expect.element(page.getByText('2 connected resources may block access')).toBeVisible()
  await expect.element(page.getByText('Private', { exact: true })).toBeVisible()
  await expect.element(page.getByRole('link', { name: 'Share ↗' })).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Share view only' })).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Share anyway' })).toBeVisible()
  await expect.element(page.getByRole('button', { name: 'Check again' })).toBeVisible()
  await expect.element(page.getByText('Couldn’t verify access to Pipeline dashboard automatically')).toBeVisible()

  const screenshotDir = import.meta.env.VITE_SCREENSHOT_DIR as string | undefined
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/new-ui-1-blocked-and-unverifiable.png` })
  }
})

it('renders verified preflight state in ShareWorkspaceDialog', async () => {
  await page.viewport(960, 760)
  renderDialog(
    [
      { gatekeeperId: 2, vendorId: 'google', resourceTitle: 'Q3 Product Roadmap' },
      { gatekeeperId: 3, vendorId: 'slack', resourceTitle: '#eng-weekly' },
    ],
    async (emails) => {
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
  )

  const input = page.getByPlaceholder('Username or email')
  await userEvent.fill(input, 'verified@cloudflare.com')

  await expect.element(page.getByText('Verified access to 2 connected resources')).toBeVisible()

  const screenshotDir = import.meta.env.VITE_SCREENSHOT_DIR as string | undefined
  if (screenshotDir) {
    await page.screenshot({ path: `${screenshotDir}/new-ui-2-verified.png` })
  }
})
