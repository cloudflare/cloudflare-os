// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SetUpConnectionDialogProps } from '@/blocks/SetUpConnectionDialog'
import { ConnectResource } from './SetUpConnection'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const dialog = { props: undefined as SetUpConnectionDialogProps | undefined }
const startResourceConfigurator = vi.fn<() => Promise<unknown>>(async () => ({ ui: { [Symbol.dispose]() {} } }))
const api = { startResourceConfigurator }

vi.mock('@/blocks/SetUpConnectionDialog', () => ({
  SetUpConnectionDialog: (props: SetUpConnectionDialogProps) => {
    dialog.props = props
    return null
  },
}))

vi.mock('@/rpc/ApiContext', () => ({
  useApi: () => ({
    api,
    reconnecting: false,
  }),
}))

vi.mock('@/rpc/ConnectionNoticeContext', () => ({
  useConnectionNotice: () => undefined,
}))

vi.mock('./useConnections', () => ({
  useConnections: () => ({
    state: {
      status: 'ready',
      connections: [
        {
          kind: 'account',
          vendorId: 'github',
          vendor: { id: 'github', displayName: 'GitHub', url: 'https://github.com' },
          resources: [{ id: 'repo', title: 'Repository', urlPattern: 'https://github.com/:owner/:repo' }],
          account: {
            id: 1,
            vendorId: 'github',
            credentialsValid: true,
            description: { displayName: 'alice@example.com', avatar: { url: '' } },
            vendor: { displayName: 'GitHub', url: 'https://github.com' },
            supportedResources: [],
          },
        },
        {
          kind: 'account',
          vendorId: 'github',
          vendor: { id: 'github', displayName: 'GitHub', url: 'https://github.com' },
          resources: [{ id: 'repo', title: 'Repository', urlPattern: 'https://github.com/:owner/:repo' }],
          account: {
            id: 2,
            vendorId: 'github',
            credentialsValid: true,
            description: { displayName: 'bob@example.com', avatar: { url: '' } },
            vendor: { displayName: 'GitHub', url: 'https://github.com' },
            supportedResources: [],
          },
        },
      ],
    },
  }),
}))

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
  host = undefined
  root = undefined
  dialog.props = undefined
  startResourceConfigurator.mockClear()
})

describe('ConnectResource', () => {
  it('requires an explicit account choice in edit mode when initialAccountId is unknown', async () => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const onConnect = vi.fn<(accountId: number, resourceUrl: string) => Promise<void>>(async () => {})

    // Add mode falls back to the viewer's first valid account.
    await act(async () => {
      root!.render(
        <ConnectResource
          open
          onOpenChange={() => {}}
          vendorId="github"
          name="GitHub"
          resourceTypeId="repo"
          resourceUrlPattern="https://github.com/:owner/:repo"
          onConnect={onConnect}
        />,
      )
    })
    expect(dialog.props?.selectedAccountId).toBe(1)
    expect(startResourceConfigurator).toHaveBeenCalledWith(1, 'repo')

    startResourceConfigurator.mockClear()

    // Edit mode without initialAccountId (legacy or another member's binding) stays unselected.
    await act(async () => {
      root!.render(
        <ConnectResource
          open
          onOpenChange={() => {}}
          vendorId="github"
          name="GitHub"
          resourceTypeId="repo"
          resourceUrlPattern="https://github.com/:owner/:repo"
          resourceUrl="https://github.com/org/repo"
          lockResourceType
          onConnect={onConnect}
        />,
      )
    })
    expect(dialog.props?.selectedAccountId).toBeUndefined()
    expect(startResourceConfigurator).not.toHaveBeenCalled()

    // Explicitly selecting an account starts the configurator for that account.
    await act(async () => {
      dialog.props?.onSelectAccount(2)
    })
    expect(dialog.props?.selectedAccountId).toBe(2)
    expect(startResourceConfigurator).toHaveBeenCalledWith(2, 'repo')
  })

  it('pre-selects initialAccountId in edit mode when available', async () => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await act(async () => {
      root!.render(
        <ConnectResource
          open
          onOpenChange={() => {}}
          vendorId="github"
          name="GitHub"
          resourceTypeId="repo"
          resourceUrlPattern="https://github.com/:owner/:repo"
          resourceUrl="https://github.com/org/repo"
          initialAccountId={2}
          lockResourceType
          onConnect={async () => {}}
        />,
      )
    })
    expect(dialog.props?.selectedAccountId).toBe(2)
    expect(startResourceConfigurator).toHaveBeenCalledWith(2, 'repo')
  })
})
