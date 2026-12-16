import { GitBranchIcon, PlugSocketIcon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { attachmentKind } from '@/files/attachmentKind'
import { ATTACHMENT_KIND_ICONS } from '@/blocks/attachmentKindIcons'
import { FormatIcon } from '@/components/FormatIcon'
import type { AsideItem } from './asideItems'

/** What kind of thing an item is, as an icon: the output's format, the file's kind, or the connection's service. */
export const asideItemIcon = (item: AsideItem) => {
  if (item.kind === 'connection') {
    const { service } = item.connection
    return service ? <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} bare /> : <PlugSocketIcon aria-hidden="true" />
  }
  if (item.kind === 'output') {
    return item.output.type === 'worktree' ? <GitBranchIcon aria-hidden="true" /> : <FormatIcon name={item.output.format?.icon} />
  }
  const Glyph = ATTACHMENT_KIND_ICONS[attachmentKind({ name: item.file.name, type: item.file.mimeType })]
  return <Glyph aria-hidden="true" />
}
