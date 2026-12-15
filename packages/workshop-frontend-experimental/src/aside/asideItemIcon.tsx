import { GitBranchIcon, PlugSocketIcon } from '@/components/icons'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import { ServiceLogo } from '@/components/ServiceLogo'
import { attachmentKind } from '@/files/attachmentKind'
import { ATTACHMENT_KIND_ICONS } from '@/blocks/attachmentKindIcons'
import type { GadgetLook, OutputRef } from '@/prefs/preferenceFields'
import { lookOver } from '@/workspaces/useWorkspaceLooks'
import type { AsideItem } from './asideItems'

/**
 * What an item is, as an icon: a gadget's own (as `lookOf` has it, `useGadgetLooks`, or else as
 * the agent that made it said, or else its format's), the file's kind, or the connection's service.
 */
export const asideItemIcon = (item: AsideItem, lookOf?: (gadget: OutputRef) => GadgetLook | undefined) => {
  if (item.kind === 'connection') {
    const { service } = item.connection
    return service ? <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} bare /> : <PlugSocketIcon aria-hidden="true" />
  }
  if (item.kind === 'output') {
    if (item.output.type === 'worktree') return <GitBranchIcon aria-hidden="true" />
    return <GadgetIcon {...gadgetLookOf(lookOver(item.output.look, lookOf?.(item.output)), item.output.format?.icon)} small />
  }
  const Glyph = ATTACHMENT_KIND_ICONS[attachmentKind({ name: item.file.name, type: item.file.mimeType })]
  return <Glyph aria-hidden="true" />
}
