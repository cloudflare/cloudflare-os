import { useSyncExternalStore } from 'react'
import {
  readAgentsActivityPill,
  readAgentsGadgetHeaderPill,
  readAgentsHomeStrip,
  readAgentsInlineAppBadges,
  subscribeAgentsActivityPill,
  subscribeAgentsGadgetHeaderPill,
  subscribeAgentsHomeStrip,
  subscribeAgentsInlineAppBadges,
  writeAgentsActivityPill,
  writeAgentsGadgetHeaderPill,
  writeAgentsHomeStrip,
  writeAgentsInlineAppBadges,
} from '@/prefs/agentsProto'

/** The active Agents visibility prototype toggles on this device. */
export const useAgentsProto = () => {
  const activityPill = useSyncExternalStore(subscribeAgentsActivityPill, readAgentsActivityPill)
  const gadgetHeaderPill = useSyncExternalStore(subscribeAgentsGadgetHeaderPill, readAgentsGadgetHeaderPill)
  const homeStrip = useSyncExternalStore(subscribeAgentsHomeStrip, readAgentsHomeStrip)
  const inlineAppBadges = useSyncExternalStore(subscribeAgentsInlineAppBadges, readAgentsInlineAppBadges)
  return {
    activityPill,
    setActivityPill: writeAgentsActivityPill,
    gadgetHeaderPill,
    setGadgetHeaderPill: writeAgentsGadgetHeaderPill,
    homeStrip,
    setHomeStrip: writeAgentsHomeStrip,
    inlineAppBadges,
    setInlineAppBadges: writeAgentsInlineAppBadges,
  }
}
