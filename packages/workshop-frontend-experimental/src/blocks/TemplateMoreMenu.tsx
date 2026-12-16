import { Building06Icon, Download01Icon, MinusSignCircleIcon, MoreHorizontalIcon } from '@/components/icons'
import { DropdownMenu } from '@gadgets/ui'

export type TemplateMoreMenuProps = {
  /** The template's title, for the menu's name. */
  title: string
  /** Saves it to the device as a file another Workshop can upload. Left out where it cannot be. */
  onDownload?: () => void
  /** It is being saved, which the item waits for. */
  downloading?: boolean
  /**
   * Whether the deployment features it, and the way to change that, for one of the deployment's
   * admins. Left out for everyone else, and for a template that cannot be featured.
   */
  featuring?: { featured: boolean; onFeaturedChange: (featured: boolean) => void; busy?: boolean }
  /**
   * Takes it out of the viewer's library, for one of someone else's that they saved, as starring
   * it does. Left out for any other. `removing` is that under way.
   */
  onRemove?: () => void
  removing?: boolean
}

/**
 * What else can be done with a template from its page, beside its star: saving it to the device
 * as a file, and, for a deployment admin, featuring it, which lists it for everyone as the
 * organization's own, or no longer doing so; and, last, taking one they saved out of their
 * library. Nothing where there is none of these.
 */
export const TemplateMoreMenu = ({ title, onDownload, downloading = false, featuring, onRemove, removing = false }: TemplateMoreMenuProps) => {
  if (!onDownload && !featuring && !onRemove) return null
  return (
    <DropdownMenu icon={MoreHorizontalIcon} aria-label={`More for ${title}`} align="end">
      {onDownload && <DropdownMenu.Item icon={Download01Icon} disabled={downloading} onSelect={onDownload}>{downloading ? 'Downloading…' : 'Download'}</DropdownMenu.Item>}
      {onDownload && featuring && <DropdownMenu.Separator />}
      {featuring && (
        <DropdownMenu.Item
          // The organization's mark, which a featured template is listed under.
          icon={Building06Icon}
          disabled={featuring.busy}
          description={featuring.featured ? 'It’s listed for everyone here as your organization’s.' : 'Lists it for everyone here as your organization’s.'}
          onSelect={() => featuring.onFeaturedChange(!featuring.featured)}
        >
          {featuring.featured ? 'Stop featuring' : 'Feature for everyone'}
        </DropdownMenu.Item>
      )}
      {onRemove && (onDownload || featuring) && <DropdownMenu.Separator />}
      {onRemove && <DropdownMenu.Item icon={MinusSignCircleIcon} disabled={removing} onSelect={onRemove}>Remove from library</DropdownMenu.Item>}
    </DropdownMenu>
  )
}
