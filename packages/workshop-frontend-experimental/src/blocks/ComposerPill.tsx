import { Chip } from '@/components/Chip'
import type { ChipAbout } from '@/components/ChipTooltip'
import { FormatIcon } from '@/components/FormatIcon'
import { CrosshairIcon, Link04Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { CommandIcon } from './CommandIcon'
import { connectionKind } from './ComposerConnectionLines'
import { focusLabel, linkSite, type FocusName, type NewDraftPill } from './composerDraft'

/**
 * What there is to say of a focus beyond its name, for the card over its pill or its chip: what
 * its gadget's page said is at the spot, which is what the agent is told is there, and that it
 * is (`is`) what was in view.
 */
export const focusAbout = (focus: FocusName, is: string): ChipAbout =>
  ({ icon: <CrosshairIcon aria-hidden="true" />, title: focusLabel(focus), description: focus.spot?.context?.trim() || undefined, facts: [is] })

/**
 * What a pill is drawn with and what there is to say of it beyond its name, in the card over it
 * while it is pointed at: what a skill is for and where it is kept, what a format or a template
 * is for, what a connection holds and is of, and what is at the spot the viewer is looking at.
 * Only what is known of it: where that is nothing, the pill has no card.
 */
export const pillAbout = (pill: NewDraftPill): ChipAbout => {
  if (pill.itemType === 'command') {
    const { title, description, kind, source } = pill.data
    return { icon: <CommandIcon command={pill.data} />, title, description, facts: [kind === 'skill' ? 'Skill' : 'Command', ...(source ? [source] : [])] }
  }
  if (pill.itemType === 'format') {
    const { noun, icon, template, description } = pill.data
    // That it is a format is no more than its pill says: only with what it is for.
    return { icon: <FormatIcon name={icon} />, title: noun, description, facts: description ? [template ? 'Blueprint' : 'Format'] : [] }
  }
  // By its site, the whole of it in its card.
  if (pill.itemType === 'link') return { icon: <Link04Icon aria-hidden="true" />, title: linkSite(pill.data.url), description: pill.data.url, href: pill.data.url }
  if (pill.itemType === 'focus') return focusAbout(pill.data, 'In view')
  const { service, title, snippet } = pill.data
  return {
    icon: service.glyph ?? <ServiceLogo bare name={service.name} src={service.logoUrl} />,
    title,
    description: snippet?.trim() || undefined,
    facts: [connectionKind(pill.data)],
  }
}

/**
 * Something a draft holds besides its words, drawn at its start as the message it is sent as
 * draws it: the skill or command it goes with, the format or template it starts with, a
 * connection it gives the chat, by its service's logo, or what the viewer is looking at beside
 * it; or a link among its words, by its site.
 */
export const ComposerPill = ({ pill }: { pill: NewDraftPill }) => {
  const { icon, title } = pillAbout(pill)
  return <Chip icon={icon}>{title}</Chip>
}
