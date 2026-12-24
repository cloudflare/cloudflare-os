import { clampSize } from '@/components/resizing'

// The shell's widths, in pixels, apart from what lays them out (`AppShell`), so that what only asks
// whether there is room needs none of it.

/** What is along the far edge: its width, which an arrow key moves by a step, as the sidebar's. */
export const END = { min: 208, max: 400, step: 8 }
/** The sidebar's width expanded. An arrow key moves it by a step. */
export const SIDEBAR = { min: 208, initial: 248, max: 400, step: 8 }
/** Collapsed, the sidebar is a rail one button wide (36), with room around it (the rail's `px-2` in `Sidebar`). */
export const RAIL = 52
/** Between the sidebar, the page and what is along the far edge. */
export const GAP = 12
// Between the sidebar and the column along the far edge, the page keeps at least this much.
const PAGE_ROOM = 480

/**
 * Whether a window `windowWidth` wide has room for a column along its far edge at its narrowest,
 * beside the sidebar as it is (`sidebar`, as it starts out if not yet changed), with the page
 * between them still wide enough to read: at its narrowest, so that widening the column takes from
 * the page rather than putting the column away, with its handle, where it could not be narrowed again.
 */
export const roomForEnd = (windowWidth: number, sidebar: { collapsed: boolean; width: number } | undefined) => {
  const near = sidebar?.collapsed ? RAIL : clampSize(sidebar?.width ?? SIDEBAR.initial, SIDEBAR.min, SIDEBAR.max)
  return windowWidth >= near + GAP + PAGE_ROOM + GAP + END.min
}
