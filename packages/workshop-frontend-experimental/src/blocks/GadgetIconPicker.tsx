import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { GADGET_ICONS, ICON_COLORS, type GadgetLookChange } from '@/prefs/preferenceFields'
import { DropdownMenu } from '@gadgets/ui'
import { GadgetIcon } from '@/components/GadgetIcon'
import { GADGET_ICON_NAMES, GADGET_LINES, gadgetIconName, type DrawnGadgetLook } from '@/components/gadgetLook'
import { WORKSPACE_COLORS } from '@/components/workspaceLook'

export type GadgetIconPickerProps = {
  /** How the icon is drawn now, whole (`gadgetLookOf`). */
  look: DrawnGadgetLook
  onLookChange: (change: GadgetLookChange) => void
  /** Open from the start, for a page come to in order to change the icon. */
  startsOpen?: boolean
}

/** The tile a gadget's icon is on at the top of its settings, where it is changed. */
export const GADGET_TILE = 'grid size-11 place-items-center rounded-2xl bg-kumo-tint text-kumo-default'

// Opened from elsewhere (Change icon), as the page may be scrolled past its header: the icon is
// brought into view as it is put on the page, so that the menu opens beside it and not out of sight.
// Called once, as the picker is put on the page again for each time it is asked for.
const bringIntoView = (tile: HTMLSpanElement | null) => tile?.scrollIntoView?.({ block: 'nearest' })

// What is chosen, said beside what it is a choice of, as the pictures have no words of their own.
const Chosen = ({ of, name }: { of: string; name: string }) => (
  <DropdownMenu.Label>{of} <span className="text-kumo-default">· {name}</span></DropdownMenu.Label>
)

/**
 * A gadget's icon, which opens what it can be drawn as when clicked, as a workspace's does
 * (`WorkspaceIconPicker`): the generated custom icon (when present), the preset glyphs in this
 * gadget's colour, and under them the colours. The icon stays where it is, beside the menu, and
 * the menu stays open, so that each choice is seen on it as it is made.
 */
export const GadgetIconPicker = ({ look, onLookChange, startsOpen = false }: GadgetIconPickerProps) => {
  const [open, setOpen] = useState(startsOpen)
  return (
    <DropdownMenu
      open={open}
      onOpenChange={setOpen}
      // On a tile of its own size, rather than the Button's size for an icon.
      icon={<span ref={startsOpen ? bringIntoView : undefined} className={GADGET_TILE}><GadgetIcon {...look} className="size-5.5" /></span>}
      aria-label="Gadget icon"
      triggerVariant="ghost"
      // As a title that can be renamed is: a rounded surface when pointed at, round as the tile
      // in it is. Its room is taken back out, so that the icon is where one that cannot be
      // changed would be.
      triggerClassName="-m-1.5 h-auto w-auto rounded-[1.375rem] p-1.5 not-data-disabled:hover:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5"
      keepTrigger
      align="center"
      // Taller than a menu is, so that the colours under fifty pictures are seen without scrolling.
      popupClassName="max-h-[min(var(--available-height),34rem)]"
    >
      <Chosen of="Icon" name={look.generating ? 'Generating…' : gadgetIconName(look.icon)} />
      <DropdownMenu.SwatchGroup value={look.icon} onValueChange={(icon) => onLookChange({ icon })} aria-label="Icon" wide>
        {look.custom && (
          <DropdownMenu.Swatch value="custom" label="Custom" caption="Custom">
            <GadgetIcon icon="custom" color={look.color} custom={look.custom} className="size-6" />
          </DropdownMenu.Swatch>
        )}
        {GADGET_ICONS.map((id) => (
          <DropdownMenu.Swatch key={id} value={id} label={GADGET_ICON_NAMES[id]}>
            <GadgetIcon icon={id} color={look.color} className="size-6" />
          </DropdownMenu.Swatch>
        ))}
      </DropdownMenu.SwatchGroup>
      <DropdownMenu.Separator />
      <Chosen of="Color" name={WORKSPACE_COLORS[look.color].name} />
      <DropdownMenu.SwatchGroup value={look.color} onValueChange={(color) => onLookChange({ color })} aria-label="Color" wide>
        {ICON_COLORS.map((id) => (
          <DropdownMenu.Swatch key={id} value={id} label={WORKSPACE_COLORS[id].name}>
            {/* The colour the glyph's line is in, which is deeper than a workspace's fill of the same name. */}
            <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-6 fill-current', GADGET_LINES[id] ?? 'text-kumo-default')}>
              <circle cx="12" cy="12" r="12" />
            </svg>
          </DropdownMenu.Swatch>
        ))}
      </DropdownMenu.SwatchGroup>
    </DropdownMenu>
  )
}
