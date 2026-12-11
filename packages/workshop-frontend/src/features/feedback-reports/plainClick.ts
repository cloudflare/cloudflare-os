import type { MouseEvent } from 'react'

/**
 * Whether a click on a link goes there in this tab: a plain primary click. Any other (a modified
 * click, which opens another tab or window, or a download) is the browser's, and leaves what the
 * link is in as it was.
 */
export const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/**
 * What a link out of a dialog takes besides where it goes. Where the dialog holds a draft
 * (`keepsDraft`) the link opens in another tab and the dialog stays as it is; otherwise a plain
 * click calls `onLeave`, which closes the dialog.
 */
export const leavingLinkProps = (keepsDraft: boolean, onLeave: () => void) => keepsDraft
  ? { target: '_blank', rel: 'noopener noreferrer' } as const
  : { onClick: (event: MouseEvent) => { if (isPlainClick(event)) onLeave() } }
