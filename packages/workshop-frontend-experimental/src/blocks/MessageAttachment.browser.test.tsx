/* eslint-disable react/react-in-jsx-scope */
// A file sent with a message, in Chromium: an image whose bytes did not come with the message, as
// in a page of history, is read as it nears the screen and shown as a picture, not a tile.

import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MessageAttachment } from './MessageAttachment'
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

// A one-pixel PNG.
const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

it('reads an image that came without its bytes, and shows it as a picture', async () => {
  const load = vi.fn<() => Promise<Uint8Array>>(() => Promise.resolve(PIXEL))
  root.render(<MessageAttachment name="image.png" mimeType="image/png" load={load} onOpen={() => {}} />)
  await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull())
  expect(load).toHaveBeenCalledOnce()
})

it('reads nothing for an image whose bytes came with it', async () => {
  const load = vi.fn<() => Promise<Uint8Array>>(() => Promise.resolve(PIXEL))
  root.render(<MessageAttachment name="image.png" mimeType="image/png" content={PIXEL} load={load} onOpen={() => {}} />)
  await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull())
  expect(load).not.toHaveBeenCalled()
})
