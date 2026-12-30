import { cn } from '@cloudflare/kumo/utils'
import { LinkButton, Tooltip } from '@gadgets/ui'
import { closeHoverCards } from '@/components/HoverCard'
import { FOCUS_RING } from '@/components/focusRing'
import { AppPinIcon } from './AppPinIcon'
import type { PinnedApp } from './PinnedWorkspaces'

export type AppRailItemProps = PinnedApp & {
  selected?: boolean
  menuOpen?: boolean
  onSelect: () => void
}

/**
 * An app pinned to the sidebar, on the collapsed sidebar's rail: its icon alone, as a workspace's
 * is there (`WorkspaceRailItem`), which goes to its page, with its title in a tooltip at once.
 */
export const AppRailItem = ({ id, title, icon, look, href, selected, menuOpen, onSelect }: AppRailItemProps) => (
  <Tooltip side="right" delay={0} content={<span className="block font-medium">{title}</span>}>
    <LinkButton
      href={href}
      data-app-id={id}
      data-menu-open={menuOpen || undefined}
      onClick={onSelect}
      // Its tooltip takes the place of a workspace's card, which would be left open beside it.
      onPointerEnter={closeHoverCards}
      aria-label={title}
      aria-current={selected || undefined}
      className={cn(
        // A rectangular hit area keeps hover stable at the rounded corners as the underlay grows.
        "relative after:absolute after:inset-0 after:content-['']",
        'grid size-10 place-items-center rounded-xl not-data-underlay:hover:bg-kumo-contrast/8', FOCUS_RING,
        selected && 'not-data-underlay:bg-kumo-contrast/8',
      )}
    >
      <AppPinIcon icon={icon} look={look} small />
    </LinkButton>
  </Tooltip>
)
