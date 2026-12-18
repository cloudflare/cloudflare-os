/**
 * The bar docked at the top of the composer's box, which says what waits on the user (proposed
 * changes, pending and staged actions) and offers what settles it. It belongs to the box, so it
 * takes no fill of its own: small text on the box's white, set off from the prompt by a hairline.
 */
export const composerBarClass = 'relative flex overflow-hidden border-b border-kumo-line'

/** One line of that bar: what it is at the start, its actions at the end. */
export const composerBarRowClass = 'flex items-center gap-1.5 py-1 pl-3 pr-1.5 text-[12px] leading-4 tracking-[-0.2px]'
