import { flag, watched } from './watched'

const store = watched('workshop-app:compact-pins', flag, false)

/** Whether what is pinned to the sidebar is drawn as its icons alone, each named when pointed at, on this device. */
export const readCompactPins = store.read
export const writeCompactPins = store.write
export const subscribeCompactPins = store.subscribe
