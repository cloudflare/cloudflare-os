import { Download01Icon, MoreHorizontalIcon } from '@/components/icons'
import { DropdownMenu } from '@gadgets/ui'

export type TemplateMoreMenuProps = {
  /** The template's title, for the menu's name. */
  title: string
  /** Saves it to the device as a file another Workshop can upload. Left out where it cannot be. */
  onDownload?: () => void
  /** It is being saved, which the item waits for. */
  downloading?: boolean
}

/**
 * What else can be done with a template from its page, beside its star: saving it to the device
 * as a file. Nothing where there is nothing to offer.
 */
export const TemplateMoreMenu = ({ title, onDownload, downloading = false }: TemplateMoreMenuProps) => {
  if (!onDownload) return null
  return (
    <DropdownMenu icon={MoreHorizontalIcon} aria-label={`More for ${title}`} align="end">
      <DropdownMenu.Item icon={Download01Icon} disabled={downloading} onSelect={onDownload}>{downloading ? 'Downloading…' : 'Download'}</DropdownMenu.Item>
    </DropdownMenu>
  )
}
