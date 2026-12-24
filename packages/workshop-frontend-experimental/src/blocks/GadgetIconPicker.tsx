import { useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { GADGET_ICONS, ICON_COLORS } from '@/prefs/preferenceFields'
import { DropdownMenu } from '@gadgets/ui'
import { PaintBoardIcon } from '@/components/icons'
import { GadgetIcon } from '@/components/GadgetIcon'
import { GADGET_ICON_NAMES, GADGET_LINES, type DrawnGadgetLook } from '@/components/gadgetLook'
import { WORKSPACE_COLORS } from '@/components/workspaceLook'

export type GadgetIconPickerProps = {
  /** How the icon is drawn now, whole (`gadgetLookOf`). */
  look: DrawnGadgetLook
  onLookChange: (look: DrawnGadgetLook) => void
}

// Taller than a menu is, so that the colours under fifty pictures are seen without scrolling.
const TALL = 'max-h-[min(var(--available-height),31rem)]'

/** The tile a gadget's icon is on at the top of its settings, where it is changed. */
export const GADGET_TILE = 'grid size-11 place-items-center rounded-2xl bg-kumo-tint text-kumo-default'

// What is chosen, said beside what it is a choice of, as the pictures have no words of their own.
const Chosen = ({ of, name }: { of: string; name: string }) => (
  <DropdownMenu.Label>{of} <span className="text-kumo-default">· {name}</span></DropdownMenu.Label>
)

/**
 * What a gadget's icon can be drawn as, in a menu: the pictures, each in its colour, and under them
 * the colours. A colour is seen on the pictures as it is chosen, and choosing a picture is done.
 */
const GadgetLookChoices = ({ look, onLookChange }: GadgetIconPickerProps) => (
  <>
    <Chosen of="Icon" name={GADGET_ICON_NAMES[look.icon]} />
    <DropdownMenu.SwatchGroup value={look.icon} onValueChange={(icon) => onLookChange({ ...look, icon })} aria-label="Icon" wide>
      {GADGET_ICONS.map((id) => (
        <DropdownMenu.Swatch key={id} value={id} label={GADGET_ICON_NAMES[id]} closes>
          <GadgetIcon icon={id} color={look.color} className="size-6" />
        </DropdownMenu.Swatch>
      ))}
    </DropdownMenu.SwatchGroup>
    <DropdownMenu.Separator />
    <Chosen of="Color" name={WORKSPACE_COLORS[look.color].name} />
    <DropdownMenu.SwatchGroup value={look.color} onValueChange={(color) => onLookChange({ ...look, color })} aria-label="Color" wide>
      {ICON_COLORS.map((id) => (
        <DropdownMenu.Swatch key={id} value={id} label={WORKSPACE_COLORS[id].name}>
          {/* The colour the glyph's line is in, which is deeper than a workspace's fill of the same name. */}
          <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-6 fill-current', GADGET_LINES[id] ?? 'text-kumo-default')}>
            <circle cx="12" cy="12" r="12" />
          </svg>
        </DropdownMenu.Swatch>
      ))}
    </DropdownMenu.SwatchGroup>
  </>
)

/**
 * A gadget's icon, which opens what it can be drawn as when clicked, as a workspace's does
 * (`WorkspaceIconPicker`). The icon stays where it is, beside the menu, so that a colour is seen
 * on it as it is chosen; choosing a picture closes the menu.
 */
export const GadgetIconPicker = ({ look, onLookChange }: GadgetIconPickerProps) => (
  <DropdownMenu
    // On a tile of its own size, rather than the Button's size for an icon.
    icon={<span className={GADGET_TILE}><GadgetIcon {...look} className="size-5.5" /></span>}
    aria-label="Gadget icon"
    triggerVariant="ghost"
    // As a title that can be renamed is: a rounded surface when pointed at, round as the tile
    // in it is. Its room is taken back out, so that the icon is where one that cannot be
    // changed would be.
    triggerClassName="-m-1.5 h-auto w-auto rounded-[1.375rem] p-1.5 not-data-disabled:hover:bg-kumo-contrast/5 data-popup-open:bg-kumo-contrast/5"
    keepTrigger
    align="center"
    popupClassName={TALL}
  >
    <GadgetLookChoices look={look} onLookChange={onLookChange} />
  </DropdownMenu>
)

/**
 * Changing a gadget's icon from a menu that has it, such as the one a row in a list opens on a
 * right click: how it is drawn (`look`), and the way to keep another, for everyone who sees it,
 * which rejects if it is refused.
 */
export type GadgetLookChange = { look: DrawnGadgetLook; onLookChange: (look: DrawnGadgetLook) => Promise<void> }

/**
 * Change icon, in a menu of what can be done to a gadget: what its icon can be drawn as, beside
 * that menu. A colour is seen at once, chosen, as the menu stays open for a picture; the gadget's
 * own look, once it says another, is what is shown from then on.
 */
export const GadgetLookSubmenu = ({ look, onLookChange }: GadgetLookChange) => {
  const [chosen, setChosen] = useState<{ was: DrawnGadgetLook; look: DrawnGadgetLook }>()
  // Shown until the gadget says another look than it had, the one chosen or not.
  if (chosen && (chosen.was.icon !== look.icon || chosen.was.color !== look.color)) setChosen(undefined)
  return (
    <DropdownMenu.Submenu label="Change icon" icon={PaintBoardIcon} popupClassName={TALL}>
      <GadgetLookChoices
        look={chosen?.look ?? look}
        onLookChange={(next) => {
          setChosen({ was: look, look: next })
          // Refused, only this choice is put back: one made since stands.
          onLookChange(next).catch(() => setChosen((current) => (current?.look === next ? undefined : current)))
        }}
      />
    </DropdownMenu.Submenu>
  )
}
