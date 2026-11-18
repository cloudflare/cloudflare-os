import type { MouseEvent } from 'react'

/**
 * Whether a click on a link goes there in this tab: a plain primary click. Any other (a modified
 * click, which opens another tab or window, or a download) is the browser's, and leaves what the
 * link is in as it was.
 */
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
