import { expect, it } from 'vitest'
import html from '../index.html?raw'

// The page's own policy is what keeps a frame it draws from going to another address, which a
// view that reads its reply's files could otherwise take them to. It is one line of index.html
// that nothing else would miss.
it('keeps every frame the page draws on the page it was written with', () => {
  expect(html).toMatch(/<meta http-equiv="Content-Security-Policy" content="frame-src srcdoc:;"\s*\/?>/)
})
