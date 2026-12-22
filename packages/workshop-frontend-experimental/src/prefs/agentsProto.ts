import { flag, watched } from './watched'

const activityPillStore = watched('workshop-app:proto:agents-activity-pill', flag, true)
const gadgetHeaderPillStore = watched('workshop-app:proto:agents-gadget-header-pill', flag, true)
const homeRunningStripStore = watched('workshop-app:proto:agents-home-strip', flag, true)
const inlineAppBadgesStore = watched('workshop-app:proto:agents-inline-app-badges', flag, true)

export const readAgentsActivityPill = activityPillStore.read
export const writeAgentsActivityPill = activityPillStore.write
export const subscribeAgentsActivityPill = activityPillStore.subscribe

export const readAgentsGadgetHeaderPill = gadgetHeaderPillStore.read
export const writeAgentsGadgetHeaderPill = gadgetHeaderPillStore.write
export const subscribeAgentsGadgetHeaderPill = gadgetHeaderPillStore.subscribe

export const readAgentsHomeStrip = homeRunningStripStore.read
export const writeAgentsHomeStrip = homeRunningStripStore.write
export const subscribeAgentsHomeStrip = homeRunningStripStore.subscribe

export const readAgentsInlineAppBadges = inlineAppBadgesStore.read
export const writeAgentsInlineAppBadges = inlineAppBadgesStore.write
export const subscribeAgentsInlineAppBadges = inlineAppBadgesStore.subscribe
