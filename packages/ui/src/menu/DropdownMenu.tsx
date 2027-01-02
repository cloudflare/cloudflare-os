import { createElement, isValidElement, useRef, type CSSProperties, type ElementType, type ReactElement, type ReactNode, type RefObject } from 'react'
import { Menu } from '@cloudflare/kumo/primitives/menu'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowDown01Icon, ArrowRight01Icon, Cancel01Icon, Tick02Icon } from '../icons/icons'
import { useMotionLevel } from '../motion/useMotionLevel'
import { Button, type ButtonProps } from '../Button'
import { useMenuMorph } from './useMenuMorph'
import './DropdownMenu.css'

type TriggerContent =
  | { label: ReactNode; icon?: ElementType | ReactElement; 'aria-label'?: string }
  // Without visible text the trigger needs an accessible name.
  | { label?: undefined; icon: ElementType | ReactElement; 'aria-label': string }

export type DropdownMenuProps = TriggerContent & {
  /** As a function, it is given the way to close the menu, for what closes it other than an item. */
  children: ReactNode | ((close: () => void) => ReactNode)
  /**
   * The menu holds something of its own to choose with, such as an `OptionPicker`, rather than
   * items: it is as wide as a submenu, and leaves the padding and the scrolling to what it holds.
   * `wide` gives what it holds a little more room, for rows that say what each choice is for.
   */
  picker?: boolean | 'wide'
  /** Sizes and styles the trigger Button; the morphing surface copies it. */
  triggerClassName?: string
  /** Sizes the popup, such as a width to suit where it opens from, which is otherwise as wide as its items. */
  popupClassName?: string
  /** Styles the popup's surface, such as no fill or edge, for one that is only what is in it. */
  surfaceClassName?: string
  /** The trigger Button's variant. A ghost trigger has no surface, so the menu's fades in as it grows. */
  triggerVariant?: ButtonProps['variant']
  /** A chevron after the label, or after the icon where there is none, for a trigger that would otherwise read as a button that acts at once. */
  caret?: boolean
  /** Positions the popup against this element instead of the trigger. */
  anchorRef?: RefObject<HTMLElement | null>
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  /**
   * Open over the trigger, keeping the popup's anchored corner where the trigger was. Otherwise the
   * popup opens beside the anchor and a ghost close button replaces the trigger, unless `keepTrigger`.
   */
  inPlace?: boolean
  /**
   * Leave the trigger showing as it is while the menu is open, rather than replacing it with a close
   * button. The menu then morphs out of a circle beside the trigger rather than out of the trigger
   * itself, so it never passes over it. Has no effect in place, where the popup covers the trigger.
   */
  keepTrigger?: boolean
  /** How long the opening morph takes, in milliseconds. Every other timing scales with it. */
  duration?: number
  /** Lifted off what it covers by a faint shadow, for one that stands apart from a surface like its own. */
  raised?: boolean
  /** Whether it is open, for whoever keeps that, such as for a menu left open. With `onOpenChange`; otherwise it opens and closes itself, and `onOpenChange` alone is only told. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * What has the focus once the menu is closed, in place of its trigger: for a menu that is part
   * of something else, such as a field's, which is where to carry on. Given how it was closed
   * (`keyboard`, or a pointer), it answers with an element, or `true` for the trigger as usual.
   */
  finalFocus?: Menu.Popup.Props['finalFocus']
}

/** The opening morph's duration that the timings in DropdownMenu.css are written for. */
const BASE_DURATION = 420

// Sized by the `--menu-*` sizes in `styles.css`, which are larger on a narrow screen, as the
// buttons menus open from are. An icon that starts an item is the menu's size, whoever drew it.
const ITEM_CLASS =
  'flex cursor-pointer items-center gap-3 rounded-2xl px-(--menu-pad-x) py-(--menu-pad-y) text-(length:--menu-text) leading-(--menu-line) text-kumo-default outline-none ' +
  'data-highlighted:bg-kumo-tint data-disabled:cursor-default [&>svg]:size-(--menu-icon)'

const renderIcon = (icon: ElementType | ReactElement | undefined): ReactElement | undefined =>
  !icon ? undefined : isValidElement(icon) ? icon : createElement(icon)

/** A menu whose surface morphs out of its trigger Button along a curved path. */
const DropdownMenuRoot = ({
  icon,
  label,
  'aria-label': ariaLabel,
  children,
  picker = false,
  triggerClassName,
  popupClassName,
  surfaceClassName,
  triggerVariant,
  caret = false,
  anchorRef,
  side = 'bottom',
  align = 'start',
  inPlace = false,
  keepTrigger = false,
  duration = 360,
  raised = false,
  open,
  onOpenChange,
  finalFocus,
}: DropdownMenuProps) => {
  const { triggerRef, popupRef } = useMenuMorph()
  const actionsRef = useRef<Menu.Root.Actions>(null)
  const time = { '--menu-time': duration / BASE_DURATION } as CSSProperties
  const iconNode = renderIcon(icon)
  // In a span, so that it keeps a chevron's size rather than taking the Button's size for an icon.
  const labelNode = caret
    ? <>{label}<span className="-me-1 flex"><ArrowDown01Icon aria-hidden="true" weight="bold" className="size-3" /></span></>
    : label
  // Only at full motion does the surface morph out of the trigger. Otherwise the trigger stays
  // as it is, or fades out under a menu that opens over it, and the menu fades in.
  const morphs = useMotionLevel() === 'full'
  const fade = inPlace && !morphs
  const keepsTrigger = (keepTrigger || !morphs) && !inPlace
  const closesFromTrigger = !inPlace && !keepsTrigger
  // Stays mounted: the × must persist while it fades out during the closing morph,
  // after Kumo has already reported the menu as closed.
  // A circle as tall as the trigger, at its start edge (where an icon sits) or its end edge.
  const close = closesFromTrigger && (
    <span aria-hidden="true" className={cn('dropdown-menu-close absolute inset-y-0 aspect-square', align === 'end' ? 'end-0' : 'start-0')}>
      <Cancel01Icon weight="bold" className="size-3.5" />
    </span>
  )

  return (
    <Menu.Root
      actionsRef={actionsRef}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Menu.Trigger
        ref={triggerRef}
        data-in-place={inPlace || undefined}
        data-fade={fade || undefined}
        render={(props, { open: shown }) => (
          <Button
            {...props}
            variant={triggerVariant}
            style={{ ...props.style, ...time }}
            icon={iconNode ? <>{iconNode}{close}</> : undefined}
            aria-label={shown && closesFromTrigger ? 'Close menu' : ariaLabel}
            className={cn('dropdown-menu-trigger relative', triggerClassName)}
          >
            {iconNode ? labelNode : <>{labelNode}{close}</>}
          </Button>
        )}
      />
      <Menu.Portal>
        <Menu.Positioner
          anchor={inPlace ? triggerRef : anchorRef ?? triggerRef}
          side={side}
          align={align}
          // The side it was placed on, which may not be the one asked for where there is no room.
          sideOffset={({ side: placed, anchor }) => {
            // In place, overlap the trigger entirely so the popup's near edge sits on the trigger's.
            if (inPlace) return placed === 'top' || placed === 'bottom' ? -anchor.height : -anchor.width
            // Open, a wide trigger is just the × circle at one end. Beside it, sit next to the
            // circle rather than past the rest of the button.
            const pastClose = anchorRef || keepsTrigger ? 0 : anchor.width - anchor.height
            const closeAtEnd = align === 'end'
            return (placed === 'right' && !closeAtEnd) || (placed === 'left' && closeAtEnd) ? 8 - pastClose : 8
          }}
          collisionPadding={12}
          className="z-50"
        >
          <Menu.Popup
            ref={popupRef}
            finalFocus={finalFocus}
            data-in-place={inPlace || undefined}
            data-keep-trigger={keepsTrigger || undefined}
            data-raised={raised || undefined}
            data-fade={fade || undefined}
            data-variant={triggerVariant}
            style={time}
            aria-label={ariaLabel ?? (typeof label === 'string' ? label : undefined)}
            onKeyDownCapture={(event) => {
              // An IME's confirming Enter must not also select a menu action.
              if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
                event.stopPropagation()
              }
            }}
            className={cn(
              'dropdown-menu relative isolate max-h-[min(var(--available-height),24rem)] rounded-[21px] text-kumo-default outline-none',
              // A width of its own, or it would change with the options a picker is narrowed to.
              picker === 'wide' ? 'w-80 max-w-(--available-width)' : picker ? 'w-64 max-w-(--available-width)' : 'w-max max-w-[min(var(--available-width),28rem)]',
              popupClassName,
            )}
          >
            <div aria-hidden="true" className={cn('dropdown-menu-surface pointer-events-none absolute -z-10 bg-kumo-base ring-1 ring-kumo-contrast/6', surfaceClassName)}>
              <div className="absolute inset-0 rounded-[inherit]" />
            </div>
            {/* A copy of the trigger rides the surface, so the button itself appears to morph. */}
            <div inert aria-hidden="true" className="dropdown-menu-ghost pointer-events-none absolute">
              <Button icon={iconNode} aria-label="" tabIndex={-1} variant={triggerVariant} className={cn(triggerClassName, 'h-full w-full')}>
                {labelNode}
              </Button>
            </div>
            <div className="dropdown-menu-content max-h-[inherit]">
              <div
                className={cn(
                  'dropdown-menu-items max-h-[inherit] rounded-[inherit]',
                  picker ? 'flex flex-col overflow-hidden' : 'overflow-y-auto overscroll-contain p-1.5',
                )}
              >
                {typeof children === 'function' ? children(() => actionsRef.current?.close()) : children}
              </div>
            </div>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

type DropdownMenuItemProps = {
  children: ReactNode
  icon?: ElementType
  onSelect?: () => void
  disabled?: boolean
  /** Text for typeahead when the children are not plain text. */
  label?: string
  /** It takes something away, such as someone's access, which its colour says. */
  danger?: boolean
  /** The menu stays open once it is chosen, for an item whose answer shows in the menu, such as Try again. */
  keepOpen?: boolean
  /** What choosing it does, in a line or two under it, for an item whose name alone does not say. */
  description?: ReactNode
  /** A picture that starts the item, in place of its icon, on a faint square of its own: an `Illustration`. */
  illustration?: ReactNode
  /**
   * Choosing it takes away what the menu is in, as Hide does a pane: the menu is gone at once,
   * rather than closing back into its button, which is going too, towards wherever that was.
   */
  removesMenu?: boolean
}

const DropdownMenuItem = ({ children, icon: Icon, onSelect, disabled, label, danger, keepOpen, description, illustration, removesMenu = false }: DropdownMenuItemProps) => (
  <Menu.Item
    onClick={(event) => {
      if (removesMenu) event.currentTarget.closest<HTMLElement>('.dropdown-menu')?.setAttribute('data-gone', '')
      onSelect?.()
    }}
    closeOnClick={!keepOpen} disabled={disabled} label={label} className={cn(ITEM_CLASS, description && 'items-start', illustration && 'items-center p-1.5 pe-3', danger && 'text-kumo-danger')}>
    {illustration && (
      // On a faint square of its own, with the picture smaller in it, so it sits back from the text.
      <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-2xl bg-kumo-contrast/3 [&>svg]:size-7">{illustration}</span>
    )}
    {/* Level with the first line, not the middle of the item. */}
    {!illustration && Icon && <Icon aria-hidden="true" className={cn('shrink-0', description && 'mt-[calc((var(--menu-line)-var(--menu-icon))/2)]')} />}
    {description ? (
      <span className="flex max-w-60 min-w-0 flex-col">
        <span>{children}</span>
        <span className="text-(length:--menu-detail-text) leading-(--menu-detail-line) text-pretty text-kumo-subtle">{description}</span>
      </span>
    ) : children}
  </Menu.Item>
)

const DropdownMenuSeparator = () => <Menu.Separator className="mx-(--menu-pad-x) my-1 h-px bg-kumo-line" />

/** A line over items that says what they are a choice of: "Sort by". */
const DropdownMenuLabel = ({ children }: { children: ReactNode }) => (
  <div className="px-(--menu-pad-x) pt-2 pb-1 text-(length:--menu-detail-text) leading-(--menu-detail-line) text-kumo-subtle">{children}</div>
)

// The tick an item that is chosen ends with. Its room is kept, so that choosing moves nothing.
const TICK_SLOT = 'ms-auto grid size-(--menu-icon) shrink-0 place-items-center'
const tick = <Tick02Icon aria-hidden="true" weight="bold" className="size-(--menu-icon)" />

type DropdownMenuRadioGroupProps<Value extends string> = {
  value: Value
  onValueChange: (value: Value) => void
  /** What its items are a choice of: "Sort by". */
  'aria-label': string
  /** The choices (`DropdownMenu.RadioItem`). */
  children: ReactNode
}

/** Items of which one is chosen. */
const DropdownMenuRadioGroup = <Value extends string>({ value, onValueChange, 'aria-label': label, children }: DropdownMenuRadioGroupProps<Value>) => (
  <Menu.RadioGroup value={value} onValueChange={(next: Value) => onValueChange(next)} aria-label={label}>{children}</Menu.RadioGroup>
)

type DropdownMenuRadioItemProps = {
  value: string
  children: ReactNode
  /** What choosing it means, in a line or two under it, as an item's `description`. */
  description?: ReactNode
  disabled?: boolean
}

/** One choice of a `DropdownMenu.RadioGroup`, ticked while it is the one chosen. Choosing closes the menu. */
const DropdownMenuRadioItem = ({ value, children, description, disabled }: DropdownMenuRadioItemProps) => (
  <Menu.RadioItem value={value} closeOnClick disabled={disabled} className={cn(ITEM_CLASS, description && 'items-start', 'data-disabled:opacity-50')}>
    {description ? (
      <span className="flex max-w-60 min-w-0 flex-col">
        <span>{children}</span>
        <span className="text-(length:--menu-detail-text) leading-(--menu-detail-line) text-pretty text-kumo-subtle">{description}</span>
      </span>
    ) : children}
    {/* Level with the first line, not the middle of the item. */}
    <span className={cn(TICK_SLOT, description && 'mt-[calc((var(--menu-line)-var(--menu-icon))/2)]')}><Menu.RadioItemIndicator>{tick}</Menu.RadioItemIndicator></span>
  </Menu.RadioItem>
)

type DropdownMenuSwatchGroupProps<Value extends string> = {
  value: Value
  onValueChange: (value: Value) => void
  /** What its swatches are a choice of: "Color". */
  'aria-label': string
  /** Ten to a line where there is room, and fewer on a narrow screen, each a little smaller, for a choice among many. */
  wide?: boolean
  /** The choices (`DropdownMenu.Swatch`). */
  children: ReactNode
}

/** Choices that are drawn rather than named, such as icons or colours, four to a line, of which one is chosen. */
const DropdownMenuSwatchGroup = <Value extends string>({ value, onValueChange, 'aria-label': label, wide, children }: DropdownMenuSwatchGroupProps<Value>) => (
  <Menu.RadioGroup value={value} onValueChange={(next: Value) => onValueChange(next)} aria-label={label} className={cn('grid', wide ? 'grid-cols-6 *:size-11 min-[25rem]:grid-cols-8 sm:grid-cols-10' : 'grid-cols-4')}>{children}</Menu.RadioGroup>
)

type DropdownMenuSwatchProps = {
  value: string
  /** What it is, as it is not said in the menu: "Red". */
  label: string
  /** What it is drawn as. */
  children: ReactNode
  /** Choosing it closes the menu, for the choice that finishes what the menu is for. */
  closes?: boolean
}

/**
 * One choice of a `DropdownMenu.SwatchGroup`, on a darker tile while it is the one chosen. Unless
 * it `closes`, the menu stays open, so that the choice is seen where it is made for, and another
 * can be made.
 */
const DropdownMenuSwatch = ({ value, label, children, closes = false }: DropdownMenuSwatchProps) => (
  <Menu.RadioItem
    value={value}
    label={label}
    closeOnClick={closes}
    aria-label={label}
    title={label}
    className="grid size-12 cursor-pointer place-items-center rounded-2xl outline-none not-data-checked:data-highlighted:bg-kumo-tint data-checked:bg-kumo-contrast/8 data-checked:data-highlighted:bg-kumo-contrast/12"
  >
    {children}
  </Menu.RadioItem>
)

type DropdownMenuCheckboxItemProps = {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  children: ReactNode
}

/** An item that is on or off, ticked while on. The menu stays open, so that several can be set. */
const DropdownMenuCheckboxItem = ({ checked, onCheckedChange, children }: DropdownMenuCheckboxItemProps) => (
  <Menu.CheckboxItem checked={checked} onCheckedChange={(next) => onCheckedChange(next)} className={ITEM_CLASS}>
    {children}
    <span className={TICK_SLOT}><Menu.CheckboxItemIndicator>{tick}</Menu.CheckboxItemIndicator></span>
  </Menu.CheckboxItem>
)

type DropdownMenuSubmenuProps = {
  /** What the menu is of, as its item in the menu it opens from. */
  label: string
  icon?: ElementType
  /** What the item says of the menu before it is opened, such as how many of its options are on. */
  detail?: ReactNode
  /** What the menu holds: items, or something of its own to choose with, such as an `OptionPicker`. */
  children: ReactNode
  /** It holds something of its own to choose with rather than items, as `DropdownMenu`'s `picker`. */
  picker?: boolean
  /** Sizes the menu, such as taller than a menu is for many choices, as `DropdownMenu`'s `popupClassName`. */
  popupClassName?: string
}

/**
 * An item that opens a menu of its own beside the one it is in, for what there is too much of to
 * list in place. It opens when pointed at or with the arrow key towards it, and is simply there:
 * only the menu it opens from morphs out of a button.
 */
const DropdownMenuSubmenu = ({ label, icon: Icon, detail, children, picker = false, popupClassName }: DropdownMenuSubmenuProps) => (
  <Menu.SubmenuRoot>
    <Menu.SubmenuTrigger className={cn(ITEM_CLASS, 'data-popup-open:bg-kumo-tint')}>
      {Icon && <Icon aria-hidden="true" className="shrink-0" />}
      {label}
      <span className="ms-auto flex items-center gap-2 text-kumo-subtle">
        {detail}
        <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3" />
      </span>
    </Menu.SubmenuTrigger>
    <Menu.Portal>
      <Menu.Positioner sideOffset={10} alignOffset={-6} collisionPadding={12} className="z-50">
        <Menu.Popup
          aria-label={label}
          className={cn(
            'flex max-h-[min(var(--available-height),24rem)] origin-[var(--transform-origin)] flex-col overflow-hidden rounded-[21px] bg-kumo-base text-kumo-default ring-1 ring-kumo-contrast/6 outline-none transition-[opacity,scale] duration-150 data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0 motion-reduce:transition-none',
            // As the menu it opens from: a picker a width of its own, items as wide as they are.
            picker ? 'w-64 max-w-(--available-width)' : 'w-max max-w-[min(var(--available-width),28rem)]',
            popupClassName,
          )}
        >
          {picker ? children : <div className="overflow-y-auto overscroll-contain p-1.5">{children}</div>}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.SubmenuRoot>
)

export const DropdownMenu = Object.assign(DropdownMenuRoot, {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Label: DropdownMenuLabel,
  RadioGroup: DropdownMenuRadioGroup,
  RadioItem: DropdownMenuRadioItem,
  SwatchGroup: DropdownMenuSwatchGroup,
  Swatch: DropdownMenuSwatch,
  CheckboxItem: DropdownMenuCheckboxItem,
  Submenu: DropdownMenuSubmenu,
})
