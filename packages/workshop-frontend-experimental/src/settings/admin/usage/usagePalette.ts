import type { AdminUsagePurpose } from '@gadgets/workshop-shared/api'
import type { ChartTone } from '@/components/chartTones'

/**
 * What each colour means in Insights, the same on every view: a source of activity (Chats,
 * Agents, Automations, Gadgets, and Housekeeping for spend) is its colour wherever it is drawn,
 * money is teal, and people, which most charts are about, are the text's own colour.
 */
export const SOURCE_TONES: Record<AdminUsagePurpose, ChartTone> = {
  chat: 'blue',
  agent: 'pink',
  automation: 'orange',
  gadget: 'purple',
  housekeeping: 'neutral',
}

/** Money, in charts and meters. */
export const MONEY_TONE: ChartTone = 'teal'

/** People, the series most charts are about. */
export const PEOPLE_TONE: ChartTone = 'strong'

/** People by how often they came, most to least, as one bar: the text's colour, fading. */
export const TIER_TONES = { daily: 'strong', weekly: 'neutral', occasional: 'soft', inactive: 'faint' } as const satisfies Record<string, ChartTone>
