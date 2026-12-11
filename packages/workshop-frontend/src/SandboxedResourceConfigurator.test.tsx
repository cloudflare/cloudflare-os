// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { newMessagePortRpcSession, RpcStub, RpcTarget } from 'capnweb'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceConfiguratorFrame, ResourceConfiguratorHost, ResourceConfiguratorIframe } from '@gadgets/workshop-shared/gatekeeper'
import SandboxedResourceConfigurator from './SandboxedResourceConfigurator'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('./ThemeContext', () => ({
  useTheme: () => ({ resolvedThemeMode: 'light' }),
}))

vi.mock('./errorReporting', () => ({
  forwardTrustedFrameError: () => false,
}))

class EmptyUi extends RpcTarget {}

class RecordingIframe extends RpcTarget implements ResourceConfiguratorIframe {
  readonly viewports: [top: number, height: number, visibleTop?: number][] = []
  async collectResourceUrl() { return '' }
  updateViewport(top: number, height: number, visibleTop?: number) { this.viewports.push([top, height, visibleTop]) }
  windowResized() {}
}

const GRANT = 'https://docs.google.com/import'

let container: HTMLDivElement | undefined
// What was added to the page: the container, or the scroll area holding it.
let mounted: HTMLElement | undefined
let root: Root | undefined
let host: RpcStub<ResourceConfiguratorHost> | undefined

afterEach(async () => {
  vi.unstubAllGlobals()
  host?.[Symbol.dispose]()
  host = undefined
  await act(async () => root?.unmount())
  mounted?.remove()
})

// Renders the configurator and connects to its host the way the iframe runtime does.
async function connectHost(
  onEnsureResources?: (resourceUrlPatterns: string[]) => Promise<boolean>,
  { scroller, iframeTarget }: { scroller?: HTMLElement; iframeTarget?: RecordingIframe } = {},
): Promise<RpcStub<ResourceConfiguratorHost>> {
  const frame = {
    iframeHtml: '<!doctype html><title>Configurator</title>',
    ui: new RpcStub(new EmptyUi()),
  } as unknown as ResourceConfiguratorFrame
  container = document.createElement('div')
  scroller?.append(container)
  mounted = scroller ?? container
  document.body.append(mounted)
  root = createRoot(container)
  await act(async () => root!.render(
    <SandboxedResourceConfigurator
      frame={frame}
      acceptedResourceUrlPatterns={['https://docs.google.com/document/d/:id']}
      onEnsureResources={onEnsureResources}
    />))

  const iframe = await vi.waitFor(() => {
    const element = document.body.querySelector('iframe')
    expect(element).not.toBeNull()
    return element!
  })
  const { port1, port2 } = new MessageChannel()
  host = newMessagePortRpcSession<ResourceConfiguratorHost>(port1, iframeTarget)
  window.dispatchEvent(new MessageEvent('message', {
    data: { type: 'handshake' },
    origin: 'null',
    source: iframe.contentWindow,
    ports: [port2],
  }))
  return host
}

describe('SandboxedResourceConfigurator access requests', () => {
  it("passes the configurator's patterns to the Workshop and returns its answer", async () => {
    const onEnsureResources = vi.fn<(patterns: string[]) => Promise<boolean>>(async () => false)
    const configuratorHost = await connectHost(onEnsureResources)

    await expect(configuratorHost.ensureResources([GRANT])).resolves.toBe(false)
    expect(onEnsureResources).toHaveBeenCalledExactlyOnceWith([GRANT])
  })

  it('refuses a second request while one is in flight, and accepts one after it settles', async () => {
    let finish: ((granted: boolean) => void) | undefined
    const onEnsureResources = vi.fn<(patterns: string[]) => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(true)
    const configuratorHost = await connectHost(onEnsureResources)

    const first = configuratorHost.ensureResources([GRANT])
    await vi.waitFor(() => expect(onEnsureResources).toHaveBeenCalledTimes(1))
    await expect(configuratorHost.ensureResources([GRANT]))
      .rejects.toThrow('An access request is already in progress.')

    finish!(false)
    await expect(first).resolves.toBe(false)
    await expect(configuratorHost.ensureResources([GRANT])).resolves.toBe(true)
    expect(onEnsureResources).toHaveBeenCalledTimes(2)
  })

  it("passes the Workshop's rejection back to the configurator", async () => {
    const configuratorHost = await connectHost(async () => {
      throw new Error('Authentication was cancelled.')
    })

    await expect(configuratorHost.ensureResources([GRANT]))
      .rejects.toThrow('Authentication was cancelled.')
  })

  it('refuses requests when the Workshop serves none', async () => {
    const configuratorHost = await connectHost()

    await expect(configuratorHost.ensureResources([GRANT]))
      .rejects.toThrow('This configurator cannot request access here.')
  })
})

// A modal scroll area down to 700px, from `top()`, with the frame at the window's top.
function scrollArea(top = () => 0): HTMLElement {
  const scroller = document.createElement('div')
  scroller.style.overflowY = 'auto'
  scroller.getBoundingClientRect = () => new DOMRect(0, top(), 500, 700 - top())
  return scroller
}
const iframeStyle = () => document.body.querySelector('iframe')!.style

describe('SandboxedResourceConfigurator sizing', () => {
  it('gives a form taller than the window all of its height, for the modal to scroll', async () => {
    const remote = await connectHost(undefined, { scroller: scrollArea() })
    remote.resize(1500, 1500)
    await vi.waitFor(() => expect(container!.firstElementChild).toHaveProperty('style.height', '1500px'))
    expect(iframeStyle().height).toBe('1500px')
    // Clipped to the scroll area, so the rest of the form doesn't draw over the modal's footer.
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe('inset(0px 0px 800px)'))
  })

  it("lets a popup past the form's end overlap the footer only while that end is in view", async () => {
    const remote = await connectHost(undefined, { scroller: scrollArea() })
    // Without a popup, a frame past the 700px scroll area is clipped to it.
    remote.resize(750, 750)
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe('inset(0px 0px 50px)'))
    // The same frame with a popup past its layout, still inside the 768px window, is left whole.
    remote.resize(750, 600)
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe('inset(0px)'))
    remote.resize(1600, 1300)
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe('inset(0px 0px 900px)'))
  })

  it("lets a popup overlap the footer by no more than a popup's height", async () => {
    const remote = await connectHost(undefined, { scroller: scrollArea() })
    // A frame claiming far more than a popup past its layout is clipped a popup's worth past it.
    remote.resize(4000, 100)
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe(`inset(0px 0px ${4000 - 100 - 320}px)`))
  })

  it('clips to the window when nothing scrolls the frame', async () => {
    const remote = await connectHost()
    remote.resize(1500, 1500)
    await vi.waitFor(() => expect(iframeStyle().height).toBe('1500px'))
    await vi.waitFor(() => expect(iframeStyle().clipPath).toBe(`inset(0px 0px ${1500 - window.innerHeight}px)`))
  })

  // As Android's on-screen keyboard opens and closes, under a modal that stays where it is.
  it("tells the configurator the window's height when only that changes", async () => {
    vi.stubGlobal('innerHeight', 800)
    const iframeTarget = new RecordingIframe()
    await connectHost(undefined, { iframeTarget })
    const viewports: RecordingIframe['viewports'] = [[0, 800, 0]]
    await vi.waitFor(() => expect(iframeTarget.viewports).toEqual(viewports))
    for (const height of [490, 800]) {
      vi.stubGlobal('innerHeight', height)
      window.dispatchEvent(new Event('resize'))
      viewports.push([0, height, 0])
      await vi.waitFor(() => expect(iframeTarget.viewports).toEqual(viewports))
    }
  })

  it('tells the configurator where its scroll area cuts it off above, also when only that changes', async () => {
    vi.stubGlobal('innerHeight', 800)
    let top = 60
    const iframeTarget = new RecordingIframe()
    await connectHost(undefined, { scroller: scrollArea(() => top), iframeTarget })
    await vi.waitFor(() => expect(iframeTarget.viewports).toEqual([[0, 800, 60]]))
    // Partly off the window, which then cuts it off first.
    for (top of [40, -20]) {
      window.dispatchEvent(new Event('resize'))
      await vi.waitFor(() => expect(iframeTarget.viewports.at(-1)).toEqual([0, 800, Math.max(0, top)]))
    }
    expect(iframeTarget.viewports).toHaveLength(3)
  })

  it("tells the configurator to keep popups within its scroll area while the form's end is past it", async () => {
    vi.stubGlobal('innerHeight', 800)
    const iframeTarget = new RecordingIframe()
    const remote = await connectHost(undefined, { scroller: scrollArea(), iframeTarget })
    await vi.waitFor(() => expect(iframeTarget.viewports.at(-1)).toEqual([0, 800, 0]))
    remote.resize(750, 750)
    await vi.waitFor(() => expect(iframeTarget.viewports.at(-1)).toEqual([0, 700, 0]))
    // The window ends first.
    vi.stubGlobal('innerHeight', 490)
    window.dispatchEvent(new Event('resize'))
    await vi.waitFor(() => expect(iframeTarget.viewports.at(-1)).toEqual([0, 490, 0]))
    vi.stubGlobal('innerHeight', 800)
    remote.resize(600, 600)
    await vi.waitFor(() => expect(iframeTarget.viewports.at(-1)).toEqual([0, 800, 0]))
  })
})
