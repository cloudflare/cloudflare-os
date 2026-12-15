import { GitBranchIcon, PlugSocketIcon } from '@/components/icons'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { ServiceLogo } from '@/components/ServiceLogo'
import { attachmentKind } from '@/files/attachmentKind'
import { ATTACHMENT_KIND_ICONS } from '@/blocks/attachmentKindIcons'
import type { GadgetLook, OutputRef } from '@/prefs/preferenceFields'
import type { AsideItem, AsideOutput } from './asideItems'

/**
 * How a gadget's icon is drawn, whole: as `lookOf` has it now (`useGadgetLooks`), or else, where
 * it has none, as the agent that made it said; and for what that leaves out, as its format.
 */
export const asideGadgetLook = (output: AsideOutput, lookOf?: (gadget: OutputRef) => GadgetLook | undefined) =>
  gadgetLookOf(lookOf?.(output) ?? output.look, output.format?.icon)

/**
 * What an item is, as an icon: a gadget's own (`asideGadgetLook`), the file's kind, or the
 * connection's service.
 */
export const asideItemIcon = (item: AsideItem, lookOf?: (gadget: OutputRef) => GadgetLook | undefined) => {
  if (item.kind === 'connection') {
    const { service } = item.connection
    return service ? <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} bare /> : <PlugSocketIcon aria-hidden="true" />
  }
  if (item.kind === 'output') {
    if (item.output.type === 'worktree') return <GitBranchIcon aria-hidden="true" />
    return <GadgetIcon {...asideGadgetLook(item.output, lookOf)} small />
  }
  const Glyph = ATTACHMENT_KIND_ICONS[attachmentKind({ name: item.file.name, type: item.file.mimeType })]
  return <Glyph aria-hidden="true" />
}
