import type { AdminUsagePurpose, AdminUsageTier } from '@gadgets/workshop-shared/api'
import type { ChartTone } from '@/components/chartTones'

/**
 * What each colour means in Insights, the same on every view: a source of activity (Chats,
 * Agents, Automations, Gadgets, and Housekeeping for spend) is its colour wherever it is drawn,
 * money is teal, people, which most charts are about, are the app's accent colour, and building is green.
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
export const PEOPLE_TONE: ChartTone = 'accent'

/** Building: making or changing a gadget or automation, or publishing a blueprint. */
export const BUILT_TONE: ChartTone = 'green'

/**
 * People by how often they came, as one bar: those too new to judge apart, in grey, then the accent
 * fading from most days to now and then, and those not active the bar's own empty track, so that
 * the order reads at a glance on either theme.
 */
export const TIER_TONES: Record<AdminUsageTier, ChartTone> = { new: 'neutral', frequent: 'accent', weekly: 'accentMid', occasional: 'accentLow', inactive: 'track' }

/**
 * What active people did, as one bar adding up to them: built in building's colour, chatted only
 * and used gadgets only in their sources' colours, and only signed in the faintest.
 */
export const ADOPTION_TONES = { builders: BUILT_TONE, chattedOnly: SOURCE_TONES.chat, gadgetsOnly: SOURCE_TONES.gadget, signedInOnly: 'faint' } as const satisfies Record<string, ChartTone>
