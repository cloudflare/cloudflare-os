import { describe, expect, it, vi } from 'vitest'
import { InlineViewHostImpl, inlineViewPageStart, inlineViewShell, type InlineViewFile, type InlineViewTheme } from './inlineViewFrame'

const THEME: InlineViewTheme = { scheme: 'dark', tokens: { '--color-kumo-base': 'light-dark(#fff, #111)', '--font-sans': 'system-ui' } }

const host = () => {
  const options = { onMessageRequest: vi.fn<(message: string) => void>(), onResize: vi.fn<(height: number) => void>(), onError: vi.fn<(message: string) => void>() }
  return { options, host: new InlineViewHostImpl(options) }
}

describe('InlineViewHostImpl', () => {
  it('passes on a message to suggest', () => {
    const { options, host: view } = host()
    view.requestMessage('Go with B')
    expect(options.onMessageRequest).toHaveBeenCalledWith('Go with B')
  })

  it.each([[''], ['   '], [42], [undefined]])('refuses %j as a message', (message) => {
    const { options, host: view } = host()
    expect(() => view.requestMessage(message as string)).toThrow(TypeError)
    expect(options.onMessageRequest).not.toHaveBeenCalled()
  })

  it('takes only a height that is a number', () => {
    const { options, host: view } = host()
    view.resize(120)
    view.resize(Number.NaN)
    view.resize('120' as unknown as number)
    expect(options.onResize.mock.calls).toEqual([[120]])
  })

  it('reports what the view threw as text', () => {
    const { options, host: view } = host()
    view.reportError({ toString: () => 'boom' } as unknown as string)
    expect(options.onError).toHaveBeenCalledWith('boom')
  })

  it('reads a file through the reader it was given, by the address the view names', async () => {
    const file: InlineViewFile = { oid: 'a'.repeat(40), stream: new ReadableStream() }
    const readFile = vi.fn<(source: string) => Promise<InlineViewFile>>(async () => file)
    const view = new InlineViewHostImpl({ ...host().options, readFile })

    expect(await view.readFile('worktree://OUTPUTS/spending.json')).toBe(file)
    expect(readFile).toHaveBeenCalledExactlyOnceWith('worktree://OUTPUTS/spending.json')
    // What the view's code passes is not taken at its word.
    await expect(view.readFile({ startsWith: () => true } as unknown as string)).rejects.toThrow(TypeError)
    expect(readFile).toHaveBeenCalledOnce()
  })

  it('reads no file where it was given no reader', async () => {
    await expect(host().host.readFile('worktree://OUTPUTS/spending.json')).rejects.toThrow('Files are unavailable in this view.')
  })

  it('says which image cannot be read, and that none is failing any more', () => {
    const onImageError = vi.fn<(message: string | null) => void>()
    const view = new InlineViewHostImpl({ ...host().options, onImageError })
    view.reportImageError('Could not load worktree://OUTPUTS/chart.png: File unavailable')
    view.reportImageError(null)
    expect(onImageError.mock.calls).toEqual([['Could not load worktree://OUTPUTS/chart.png: File unavailable'], [null]])
  })
})

describe('the frame', () => {
  it('loads a shell that can reach nothing and starts the bootstrap', () => {
    const shell = inlineViewShell(THEME)
    expect(shell).toContain("default-src 'none'")
    expect(shell).toContain("connect-src 'none'")
    expect(shell).toContain('<script type="module" src="data:text/javascript')
  })

  it('starts the view’s page in the theme, with nothing of its body', () => {
    const start = inlineViewPageStart(THEME)
    expect(start).toContain('color-scheme: dark;')
    expect(start).toContain('--color-kumo-base: light-dark(#fff, #111);')
    expect(start).toContain("default-src 'none'")
    expect(start).not.toContain('<script')
    expect(start.trimEnd().endsWith('<body>')).toBe(true)
  })

  it('lets images in only from the page itself, and from where a pinned file’s is shown', () => {
    for (const page of [inlineViewShell(THEME), inlineViewPageStart(THEME)]) {
      expect(page).toContain('img-src data: blob: worktree:;')
      expect(page).not.toContain('img-src data:;')
    }
  })

  it('gives the view’s code the names the agent is told of', () => {
    const bootstrap = decodeURIComponent(/src="data:text\/javascript;charset=utf-8,([^"]+)"/.exec(inlineViewShell(THEME))![1])
    expect(bootstrap).toContain('globalThis.agent = Object.freeze({')
    expect(bootstrap).toContain('send: async message =>')
    expect(bootstrap).toContain('globalThis.embeds = Object.freeze({')
    expect(bootstrap).toContain('json: async source =>')
    expect(bootstrap).toContain('text: async source =>')
  })
})
