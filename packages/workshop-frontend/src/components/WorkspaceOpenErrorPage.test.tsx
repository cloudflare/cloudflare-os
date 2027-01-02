// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES } from '@gadgets/workshop-shared/api'
import WorkspaceOpenErrorPage, {
  classifyWorkspaceOpenFailure,
  type WorkspaceAccessRequester,
  type WorkspaceOpenFailureKind,
} from './WorkspaceOpenErrorPage'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

vi.mock('./WorkshopControls', () => ({
  WorkshopButton: ({ children, onClick, type = 'button', disabled }: {
    children: ReactNode
    onClick?: () => void
    type?: 'button' | 'submit'
    disabled?: boolean
  }) => (
    <button type={type} disabled={disabled} onClick={onClick}>{children}</button>
  ),
  WorkshopInputArea: ({ label, value, onValueChange }: { label: string; value: string; onValueChange: (value: string) => void }) => (
    <textarea aria-label={label} value={value} onChange={event => onValueChange(event.target.value)} />
  ),
}))

const buttonTexts = (rendered: HTMLElement) => [...rendered.querySelectorAll('button')].map(button => button.textContent)
const press = (rendered: HTMLElement, label: string) => act(async () => {
  [...rendered.querySelectorAll('button')].find(button => button.textContent === label)!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }))
})

describe('WorkspaceOpenErrorPage', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    act(() => root?.unmount())
    container?.remove()
    root = undefined
    container = undefined
  })

  async function render(kind: WorkspaceOpenFailureKind, accessRequest?: WorkspaceAccessRequester) {
    const onRetry = vi.fn<() => void>()
    const onGoToWorkspaces = vi.fn<() => void>()
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(
      <WorkspaceOpenErrorPage
        kind={kind}
        onRetry={onRetry}
        onGoToWorkspaces={onGoToWorkspaces}
        accessRequest={accessRequest}
      />,
    ))
    return { container, onGoToWorkspaces, onRetry }
  }

  it('lets a refused visitor request access with a message, then says it is pending', async () => {
    const send = vi.fn<WorkspaceAccessRequester['send']>(async message => ({ message, requested: new Date(0) }))
    const { container: rendered } = await render('access-denied', { subject: 'gadget', load: async () => null, send })

    expect(rendered.querySelector('h1')?.textContent).toBe("You don't have access to this gadget")
    expect(buttonTexts(rendered)).toEqual(['Go to workspaces', 'Try again', 'Request access'])
    await press(rendered, 'Request access')
    const field = rendered.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '  Can I help?  ')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press(rendered, 'Send request')

    expect(send).toHaveBeenCalledExactlyOnceWith('Can I help?')
    expect(rendered.querySelector('h1')?.textContent).toBe('Access requested')
    expect(rendered.querySelector('blockquote')?.textContent).toBe('Can I help?')
    expect(buttonTexts(rendered)).toEqual(['Go to workspaces', 'Try again', 'Edit message'])
  })

  it('shows a pending request as it opens, and edits its message in place', async () => {
    const { container: rendered } = await render('access-denied', {
      subject: 'workspace',
      load: async () => ({ message: 'Hi', requested: new Date(0) }),
      send: async () => ({ requested: new Date(0) }),
    })
    await act(async () => { await Promise.resolve() })

    expect(rendered.querySelector('h1')?.textContent).toBe('Access requested')
    await press(rendered, 'Edit message')
    expect(rendered.querySelector('textarea')?.value).toBe('Hi')
    expect(buttonTexts(rendered)).toEqual(['Cancel', 'Save message'])
  })

  it('keeps a request lookup that failed apart from none, and reads it again', async () => {
    const load = vi.fn<WorkspaceAccessRequester['load']>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ message: 'Hi', requested: new Date(0) })
    const { container: rendered } = await render('access-denied', { subject: 'workspace', load, send: vi.fn<WorkspaceAccessRequester['send']>() })
    await act(async () => { await Promise.resolve() })

    // Request access over an unread request could send a blank one that erases its message.
    expect(rendered.textContent).toContain('Couldn’t check whether you already asked.')
    expect(buttonTexts(rendered)).toEqual(['Go to workspaces', 'Try again', 'Check again'])
    await press(rendered, 'Check again')
    await act(async () => { await Promise.resolve() })
    expect(rendered.querySelector('h1')?.textContent).toBe('Access requested')
    expect(rendered.querySelector('blockquote')?.textContent).toBe('Hi')
  })

  it('says a gadget whose request lookup finds nothing is gone, rather than offering to ask', async () => {
    const load = vi.fn<WorkspaceAccessRequester['load']>()
      .mockRejectedValue(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound))
    const { container: rendered } = await render('access-denied', { subject: 'gadget', load, send: vi.fn<WorkspaceAccessRequester['send']>() })
    await act(async () => { await Promise.resolve() })

    expect(rendered.querySelector('h1')?.textContent).toBe('Nothing found at this link')
    expect(buttonTexts(rendered)).toEqual(['Go to workspaces', 'Try again'])
  })

  it('reads the request again on Try again, as it may have been denied meanwhile', async () => {
    const load = vi.fn<WorkspaceAccessRequester['load']>()
      .mockResolvedValueOnce({ message: 'Hi', requested: new Date(0) })
      .mockResolvedValueOnce(null)
    const { container: rendered, onRetry } = await render('access-denied', { subject: 'workspace', load, send: vi.fn<WorkspaceAccessRequester['send']>() })
    await act(async () => { await Promise.resolve() })
    expect(rendered.querySelector('h1')?.textContent).toBe('Access requested')

    await press(rendered, 'Try again')
    await act(async () => { await Promise.resolve() })
    expect(onRetry).toHaveBeenCalledOnce()
    expect(rendered.querySelector('h1')?.textContent).toBe("You don't have access to this workspace")
  })

  it('lets someone refused a disabled share link ask the owner, who alone can let them in', async () => {
    const send = vi.fn<WorkspaceAccessRequester['send']>(async () => ({ requested: new Date(0) }))
    const { container: rendered } = await render('share-links-disabled', { subject: 'workspace', load: async () => null, send })
    await act(async () => { await Promise.resolve() })

    expect(rendered.querySelector('h1')?.textContent).toBe('Share links are turned off for this workspace')
    expect(rendered.textContent).toContain('Request access, and the workspace owner can let you in.')
    await press(rendered, 'Request access')
    await press(rendered, 'Send request')
    expect(send).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(rendered.querySelector('h1')?.textContent).toBe('Access requested')
    expect(rendered.textContent).toContain('The workspace owner can see your request and let you in.')
  })

  it('explains how to recover when access is denied without exposing workspace metadata', async () => {
    const { container: renderedContainer, onGoToWorkspaces, onRetry } = await render('access-denied')

    expect(renderedContainer.querySelector('h1')?.textContent).toBe("You don't have access to this workspace")
    expect(renderedContainer.textContent).toContain('Ask the workspace owner to grant you access, then try again.')
    expect(document.activeElement).toBe(renderedContainer.querySelector('h1'))

    const buttons = [...renderedContainer.querySelectorAll('button')]
    expect(buttons.map(button => button.textContent)).toEqual(['Go to workspaces', 'Try again'])
    act(() => buttons[0].dispatchEvent(new MouseEvent('click', { bubbles: true })))
    act(() => buttons[1].dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(onGoToWorkspaces).toHaveBeenCalledOnce()
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('gives a missing workspace a distinct, non-retryable state', async () => {
    const { container: renderedContainer } = await render('not-found')

    expect(renderedContainer.querySelector('h1')?.textContent).toBe('Workspace not found')
    expect(renderedContainer.textContent).toContain('The link may be incorrect, or the workspace may have been deleted.')
    expect([...renderedContainer.querySelectorAll('button')].map(button => button.textContent))
      .toEqual(['Go to workspaces'])
  })

  it('lets a refused redeemer retry once the owner adds them directly', async () => {
    const { container: renderedContainer } = await render('share-links-disabled')

    expect(renderedContainer.querySelector('h1')?.textContent)
      .toBe('Share links are turned off for this workspace')
    expect(renderedContainer.textContent)
      .toContain('Ask the workspace owner to add you directly, then try again.')
    // Retrying reopens without the consumed share key, so it succeeds after a direct add.
    expect([...renderedContainer.querySelectorAll('button')].map(button => button.textContent))
      .toEqual(['Go to workspaces', 'Try again'])
  })

  it('keeps unexpected failures retryable', async () => {
    const { container: renderedContainer } = await render('unexpected')

    expect(renderedContainer.querySelector('h1')?.textContent).toBe("We couldn't load this workspace")
    expect(renderedContainer.textContent).toContain('Try again. If the problem continues, return to your workspaces.')
    expect([...renderedContainer.querySelectorAll('button')].map(button => button.textContent))
      .toEqual(['Go to workspaces', 'Try again'])
  })

  it('classifies stable open error codes without treating unexpected errors as expected', () => {
    expect(classifyWorkspaceOpenFailure(
      createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied),
    )).toBe('access-denied')
    expect(classifyWorkspaceOpenFailure(
      createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound),
    )).toBe('not-found')
    expect(classifyWorkspaceOpenFailure(
      createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled),
    )).toBe('share-links-disabled')
    expect(classifyWorkspaceOpenFailure(
      new Error(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied),
    )).toBe('unexpected')
    expect(classifyWorkspaceOpenFailure(new Error('storage unavailable'))).toBe('unexpected')
  })
})
