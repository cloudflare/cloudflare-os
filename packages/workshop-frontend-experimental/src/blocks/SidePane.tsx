import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { animate, motion, useMotionValue, useMotionValueEvent, useTransform } from 'motion/react'
import { Badge } from '@cloudflare/kumo'
import { Button, DropdownMenu, HeaderBubble, motionTransition, useReducedMotion } from '@gadgets/ui'
import {
  ArrowLeft02Icon, ArrowRightFromLineIcon, Cancel01Icon, CodeIcon, CollapseIcon, Download01Icon, FileDownIcon, FullScreenIcon,
  LayoutTwoColumnIcon, LibrariesIcon, LinkSquare02Icon, MoreHorizontalIcon, PanelRightCloseIcon, RedoIcon,
  Settings02Icon, Share08Icon, SquareIcon, Tick02Icon, ViewIcon,
} from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { AvatarStack, type AvatarStackProps } from '@/components/AvatarStack'
import { Illustration } from '@/components/Illustration'
import { Grabber } from '@/components/Grabber'
import { clampSize, resistSize } from '@/components/resizing'
import { CopyLinkButton } from './CopyLinkButton'
import { ExportItems, type ExportItemsProps } from './ExportItems'
import { GadgetChatMenu, type GadgetChatMenuProps } from './GadgetChatMenu'
import { passFocus, useTakesFocus } from '@/hooks/focusHandoff'
import { LIBRARY_BUTTON_FOCUS, LIBRARY_FOCUS, LIBRARY_PICKER, LibraryButton } from './LibraryButton'
import type { PinSource } from './pinDrag'
import { SidePaneTitle } from './SidePaneTitle'

export type SidePaneItem = {
  key: string
  /** What it is: a file's name, an output's title. */
  title: string
  /** What kind of thing it is. */
  icon?: ReactElement
  /** What dragging its title to the sidebar pins (`appPinSource`), if it can be pinned. */
  pin?: Omit<PinSource, 'from'>
}

type Placement =
  /** Beside the page, showing one of what the page has, such as what its workspace made. */
  | {
      placement: 'beside'
      /** Puts the pane away. */
      onHide: () => void
      /**
       * The list of everything the page has to show beside it, such as what its workspace has
       * made, and how many there are in it: over one of them, the button that shows the list while
       * it is put away (`LibraryButton`), at the header's far end; on a narrow screen, with none
       * shown, the list is what is shown (`AsideLibrary`), which the header names.
       */
      library?: { count: number; onShow?: () => void; list?: (close: () => void) => ReactNode }
      /**
       * It takes all of the page's room, as the divider dragged all the way over has it do, and
       * `onShrink` has it back beside the page: Hide's first step, before it puts it away.
       */
      expanded?: boolean
      onShrink?: () => void
      /** Has it take all of the page's room, from the size menu, as the divider dragged all the way over does. */
      onExpand?: () => void
      /**
       * The page it is beside is a chat, rather than some other page, such as a workspace's: what
       * the button that has it back, where it took all of its room, says it shows.
       */
      besideChat?: boolean
      /**
       * Goes to the one shown's own page, as it is kept rather than as the page beside it has it,
       * from more: what it says (`Open gadget`) and doing it.
       */
      openPage?: { label: string; onOpen: () => void }
    }
  /** The page itself. */
  | {
      placement: 'page'
      /** On a narrow screen, up to what it is in: the back button at the start of the header. */
      onBack?: () => void
      /** The way to a chat with it beside it (`GadgetChatMenu`), for whoever builds where it is. */
      chat?: Omit<GadgetChatMenuProps, 'title'>
    }

export type SidePaneProps = Placement & {
  /** The one shown. There may be none. */
  active?: SidePaneItem
  /** Who else is looking at the one shown. */
  people?: AvatarStackProps['people']
  /** An address for the one shown, to copy. */
  link?: string
  /** Loads the one shown again. */
  onReload?: () => void
  /**
   * The one shown, a gadget, is a static snapshot of it, as the viewer may only view it: said in
   * the header, with when it was taken (`takenAt`, once known), and taken again from more in place
   * of Reload.
   */
  snapshot?: { takenAt?: string; onRefresh: () => void }
  /** Saves the one shown to this device. */
  onDownload?: () => void
  /** What the one shown, a gadget, can be exported as and saved to, from more (`ExportItems`). */
  exports?: ExportItemsProps
  /** Goes to the settings of the one shown, a gadget, for whoever may change it, from its menu and its title. */
  onOpenSettings?: () => void
  /**
   * Toggles showing the code of the one shown, a gadget, in its place, from more, first in it.
   * Left out where it has none to show.
   */
  onViewCode?: () => void
  /** Its code is shown in its place (`onViewCode`), so more offers the way back to the app instead. */
  viewingCode?: boolean
  /**
   * Invites people to use the one shown, with the same data as everyone else, for whoever may.
   * With `onCreateTemplate`, from a menu of its own in place of the link's button.
   */
  onInvite?: () => void
  /**
   * Why the gadget shown cannot be shared or made into a blueprint yet (e.g. it is still a chat
   * draft waiting to be kept). Disables the Share menu's items and explains why under each one.
   */
  shareDisabledReason?: string
  /**
   * Where the one shown stands as a template, for whoever may make one, which the Share menu's item
   * says: none yet (Create template), one with changes to release (Release update), or one up to
   * date (Copy template link, which `onOpen` does). `copy` is how the last copying of the link went,
   * for a moment, which the Share button says with a tick or a cross in place of its icon.
   */
  template?: { stands: 'none' | 'changes' | 'current'; onOpen: () => void; copy?: 'copied' | 'failed' }
  /**
   * Filling the window, for nothing but it, beside the page or as the page. Gone into, the header
   * goes away by itself after a moment, the once, and the bar that brings it back fades while it
   * is away, unless the pointer is near the top (`pointerNearTop`). Left out where it cannot.
   */
  fullScreen?: boolean
  onFullScreenChange?: (on: boolean) => void
  /** The pointer is near the window's top, where the bar shows again in full screen. */
  pointerNearTop?: boolean
  /**
   * Filling a narrow screen, such as a phone's, where it is as big as it gets already: there is no
   * full screen, and the step down is a back button at the start of the header.
   */
  narrow?: boolean
  /** What is shown of the one shown. */
  children: ReactNode
}

// The header's height, which is how far it goes up to be put away.
const HEADER_HEIGHT = 60
const TUCK = HEADER_HEIGHT
// The surface's top corners, the card's own (`rounded-3xl`).
// What the template's item says, by where the app stands as one.
const TEMPLATE_ITEMS = {
  none: { label: 'Create blueprint', description: 'Let others copy your gadget' },
  changes: { label: 'Release update', description: 'Release your latest changes to the blueprint' },
  current: { label: 'Copy blueprint link', description: 'Let others copy your gadget' },
} as const

const ShareItems = ({ onInvite, template }: Pick<SidePaneProps, 'onInvite' | 'template'>) => {
  const item = template && TEMPLATE_ITEMS[template.stands]
  return (
    <>
      {onInvite && (
        <DropdownMenu.Item illustration={<Illustration name="invite" />} onSelect={onInvite} description="Let others use this gadget with you">Invite people</DropdownMenu.Item>
      )}
      {template && item && (
        <DropdownMenu.Item illustration={<Illustration name="template" />} onSelect={template.onOpen} description={item.description}>{item.label}</DropdownMenu.Item>
      )}
    </>
  )
}

/** How much room it has beside the page: some of it, all of the page's, or the window. */
type Size = 'beside' | 'expanded' | 'fullScreen'
// What each size is drawn as: on its line of the size menu, and on the menu's button while it is the size it has.
const SIZE_ICONS = { beside: LayoutTwoColumnIcon, expanded: SquareIcon, fullScreen: FullScreenIcon }

const CORNER = 24
// Pulled this far out of where it was, the header goes the rest of the way when let go.
const COMMITS_AT = 0.2
// A header narrower than this, in pixels, is crammed: its name is left a few letters, and what it
// shares goes into more.
const CRAMPED_BELOW = 460
// The most the header can be tugged down on, with it all the way out: it snaps away at once, where
// let go of short of it, after any tug down, it rolls up all the same.
const TUG_AT = 120
// How long after going into full screen the header goes away by itself, in milliseconds.
const AWAY_AFTER = 1000

/**
 * A file or an output: a header, then what it shows on a surface of its own.
 *
 * Its size is the end of its header: beside the page, one menu of the sizes it can have (side by
 * side, all of the page's room, the window), the one it has ticked and drawn on the menu's button,
 * with Hide, which puts the pane away; as the page, a button into full screen and out of it; with
 * nothing shown, a button that puts it away. Going to its own page is in
 * more, as it goes somewhere rather than growing. Before those are who else is looking at it, more
 * (its code or back to the app, first, then its own page, reloading it, downloading a file,
 * exporting it, and its
 * settings, which is where it is made into a template, updated, renamed and deleted), and sharing
 * it where it can be shared (a menu of Invite user and Create template), which goes into more as a
 * submenu of its own where the header has no room for it, or else a button to copy the link. The header starts with
 * the name of the one shown, which for a gadget goes to its settings; on a narrow screen, with none
 * shown, the library's list is what is shown, and the header is its name. The library's button,
 * where its list is put away, ends the header. Where it took all of a page's
 * room, a button that puts that page back comes first, ahead of the name, but on a phone, where the
 * back button starts the header, at its end. As the page, Chat, to a chat with it beside it, is at
 * the header's far end. Both are gone in full screen.
 *
 * What is shown fills the card under the header, out to its sides and bottom, with rounded top
 * corners and a line along the top. The bar at its top pushes the header up out of the way, and
 * pulls it back down; tugged down on, with the header out, it stretches a little and rolls the
 * header up when let go, however short the tug, or at once at the most it can be pulled, as people
 * pull. Filling the window, the corners square off as the header goes.
 */
export const SidePane = (props: SidePaneProps) => {
  const { active, people = [], link, onReload, snapshot, onDownload, exports, onOpenSettings, onViewCode, viewingCode = false, onInvite, shareDisabledReason, template, onFullScreenChange, narrow = false, children } = props
  const fullScreen = !narrow && props.fullScreen === true
  const reduceMotion = useReducedMotion() ?? false

  // How far out the header is, 0 to 1. A motion value, so that dragging renders nothing again.
  const [headerShown, setHeaderShown] = useState(true)
  const reveal = useMotionValue(1)
  const grabbed = useRef(1)
  // The header was tugged away during this drag, which is over as far as the header goes.
  const tugged = useRef(false)
  const headerOffset = useTransform(reveal, (amount) => -(1 - amount) * TUCK)
  const showHeader = (shown: boolean) => {
    setHeaderShown(shown)
    if (reduceMotion) reveal.jump(shown ? 1 : 0)
    else animate(reveal, shown ? 1 : 0, motionTransition({ type: 'spring', duration: 0.3, bounce: 0.1 }))
  }

  // Gone into full screen, the header goes away by itself after a moment, so that the one shown
  // has the window; brought back, it stays. Put away that way, it is back on leaving full screen,
  // unless it was taken hold of since. Taking hold of it first is choosing for it.
  const awayTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const putAwayItself = useRef(false)
  const handled = () => {
    clearTimeout(awayTimer.current)
    putAwayItself.current = false
  }
  const fullScreenChanged = useEffectEvent((on: boolean) => {
    if (on) {
      awayTimer.current = setTimeout(() => {
        // One put away already was put away by whoever did it.
        if (reveal.get() < 1) return
        putAwayItself.current = true
        showHeader(false)
      }, AWAY_AFTER)
    } else if (putAwayItself.current) {
      putAwayItself.current = false
      showHeader(true)
    }
  })
  useEffect(() => {
    fullScreenChanged(fullScreen)
    return () => clearTimeout(awayTimer.current)
  }, [fullScreen])
  // Full screen with the header away, the bar to bring it back fades until the pointer nears the
  // top, or the keyboard comes to it.
  const barAway = fullScreen && !headerShown && props.pointerNearTop !== true

  // With the header away, the surface's top is the card's, which has an edge of its own.
  const lineOpacity = useTransform(reveal, [0, 0.5], [0, 1])
  // Filling the window, full screen or on a narrow screen, the card has no corners for the
  // surface's to meet, so they straighten as the header goes, and are square at the window's top.
  const corner = useMotionValue(CORNER)
  const fillsWindow = fullScreen || narrow
  const shapeCorners = useEffectEvent(() => corner.set(fillsWindow ? CORNER * clampSize(reveal.get(), 0, 1) : CORNER))
  useMotionValueEvent(reveal, 'change', shapeCorners)
  useLayoutEffect(() => shapeCorners(), [fillsWindow])

  // Whether the header has no room to spare, as in a narrow pane, where Share goes into more. Its
  // menu is drawn outside it, so what its width says is measured rather than asked of the CSS.
  const header = useRef<HTMLElement>(null)
  const [crammed, setCrammed] = useState(false)
  useEffect(() => {
    const element = header.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setCrammed(entry!.contentRect.width < CRAMPED_BELOW))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const shares = onInvite !== undefined || template !== undefined
  const shareInMore = crammed && shares

  const beside = props.placement === 'beside' ? props : undefined
  const page = props.placement === 'page' ? props : undefined
  // Taking all of a page's room, the header starts with the way to have that page back.
  const showPage = beside?.expanded ? beside.onShrink : undefined
  const showsPage = beside?.besideChat ? 'Show the chat' : 'Show the workspace'
  const lead = active && !fullScreen && showPage && (
    <HeaderBubble key="show-page">
      <Button icon={ArrowRightFromLineIcon} aria-label={showsPage} title={showsPage} onClick={showPage} />
    </HeaderBubble>
  )
  // As the page, its one primary action, at its far end: the way to a chat with it beside it.
  const chat = page?.chat && active && !fullScreen && (
    <HeaderBubble key="chat" origin="end">
      <GadgetChatMenu {...page.chat} title={active.title} />
    </HeaderBubble>
  )
  // Beside the page, its sizes are one menu at the end of the header, with the way to put it away.
  const size: Size = fullScreen ? 'fullScreen' : beside?.expanded ? 'expanded' : 'beside'
  const resize = (next: Size) => {
    if (next === 'fullScreen') return onFullScreenChange?.(true)
    if (fullScreen) onFullScreenChange?.(false)
    if (next === 'expanded' && !beside?.expanded) beside?.onExpand?.()
    if (next === 'beside' && beside?.expanded) beside.onShrink?.()
  }
  const stepDown = beside ? beside.onHide : page?.onBack
  // The library's list alone on a narrow screen (`AsideLibrary`), brought out by its button, has
  // focus on Back, which hands it back to that button, as `LibrarySidebar` does along the edge.
  const listAlone = narrow && beside?.library !== undefined && active === undefined
  const back = useRef<HTMLButtonElement>(null)
  useTakesFocus(LIBRARY_FOCUS, back)
  const openPage = beside?.openPage

  return (
    <section aria-label={active?.title ?? (beside?.library ? 'Library' : 'Side pane')} className="flex min-h-0 flex-1 flex-col">
      <motion.div style={{ marginTop: headerOffset }} inert={!headerShown} className="shrink-0">
        <header ref={header} style={{ height: HEADER_HEIGHT }} className="flex items-center gap-1.5 px-3">
          {narrow && stepDown && (
            <HeaderBubble key="back">
              <Button
                ref={listAlone ? back : undefined}
                icon={ArrowLeft02Icon}
                aria-label="Back"
                title="Back"
                onClick={() => {
                  if (listAlone) passFocus(LIBRARY_BUTTON_FOCUS)
                  stepDown()
                }}
              />
            </HeaderBubble>
          )}
          {/* But on a phone, which has it at the end. */}
          {!narrow && lead}
          {/* On a narrow screen, with none shown, the library's list is what is shown: its name. */}
          {beside?.library && !active && (
            <HeaderBubble key="library" name={LIBRARY_PICKER} className="min-w-0">
              <h2 className="flex items-center gap-2 ps-2 text-(length:--control-text) font-medium text-kumo-default">
                <LibrariesIcon aria-hidden="true" className="size-5 text-kumo-subtle" />
                Library
                {beside.library.count > 0 && <span className="font-normal text-kumo-subtle tabular-nums">{beside.library.count}</span>}
              </h2>
            </HeaderBubble>
          )}
          {active && (
            // Keyed, so that going to another swaps the bubble.
            <HeaderBubble key={active.key} className="min-w-0">
              <SidePaneTitle
                title={active.title}
                icon={active.icon}
                onOpenSettings={onOpenSettings}
                pin={active.pin}
              />
            </HeaderBubble>
          )}
          <span className="ms-auto flex shrink-0 items-center gap-1.5">
            {/* Something the one shown has, among what can be done with it rather than in the
                path to it, where it would read as a step further in. */}
            {people.length > 0 && (
              <HeaderBubble origin="end" className="me-1.5">
                <AvatarStack people={people} aria-label="Also here" />
              </HeaderBubble>
            )}
            {active && snapshot && (
              <HeaderBubble origin="end" className="me-1.5">
                <span title={snapshot.takenAt ? `Snapshot taken: ${snapshot.takenAt}` : undefined} className="inline-flex">
                  <Badge variant="secondary">Snapshot</Badge>
                </span>
              </HeaderBubble>
            )}
            {active && (openPage || onReload || snapshot || onDownload || exports || shareInMore || onViewCode || onOpenSettings) && (
              <HeaderBubble origin="end">
                <DropdownMenu icon={MoreHorizontalIcon} aria-label={active ? `More for ${active.title}` : 'More'} align="end">
                  {onViewCode && (viewingCode
                    ? <DropdownMenu.Item icon={ViewIcon} onSelect={onViewCode}>Show the gadget</DropdownMenu.Item>
                    : <DropdownMenu.Item icon={CodeIcon} onSelect={onViewCode}>Show the code</DropdownMenu.Item>)}
                  {shareInMore && (shareDisabledReason ? (
                    <DropdownMenu.Item icon={Share08Icon} disabled description={shareDisabledReason}>Share</DropdownMenu.Item>
                  ) : (
                    <DropdownMenu.Submenu label="Share" icon={Share08Icon}>
                      <ShareItems onInvite={onInvite} template={template} />
                    </DropdownMenu.Submenu>
                  ))}
                  {openPage && <DropdownMenu.Item icon={LinkSquare02Icon} onSelect={openPage.onOpen}>{openPage.label}</DropdownMenu.Item>}
                  {snapshot
                    ? <DropdownMenu.Item icon={RedoIcon} onSelect={snapshot.onRefresh}>Refresh snapshot</DropdownMenu.Item>
                    : onReload && <DropdownMenu.Item icon={RedoIcon} onSelect={onReload}>Reload</DropdownMenu.Item>}
                  {onDownload && <DropdownMenu.Item icon={Download01Icon} onSelect={onDownload}>Download</DropdownMenu.Item>}
                  {exports && (
                    // Its items are only there while it is open, so that each opening reads what there is again.
                    <DropdownMenu.Submenu label="Export" icon={FileDownIcon}>
                      <ExportItems {...exports} />
                    </DropdownMenu.Submenu>
                  )}
                  {onOpenSettings && (openPage || onReload || snapshot || onDownload || exports || shareInMore || onViewCode) && <DropdownMenu.Separator />}
                  {onOpenSettings && <DropdownMenu.Item icon={Settings02Icon} onSelect={onOpenSettings}>Gadget settings</DropdownMenu.Item>}
                </DropdownMenu>
              </HeaderBubble>
            )}
            {/* Keyed, so that the one button swaps for the other. In more instead where there is no room. */}
            {active && shares && !crammed && (
              <HeaderBubble key="share" origin="end">
                {shareDisabledReason ? (
                  <Button icon={Share08Icon} disabled aria-label={shareDisabledReason} title={shareDisabledReason} />
                ) : (
                  <DropdownMenu
                    icon={template?.copy === 'copied' ? Tick02Icon : template?.copy === 'failed' ? Cancel01Icon : Share08Icon}
                    aria-label={template?.copy === 'copied' ? 'Blueprint link copied' : template?.copy === 'failed' ? 'Couldn’t copy the blueprint link' : 'Share'}
                    align="end"
                    inPlace
                  >
                    <ShareItems onInvite={onInvite} template={template} />
                  </DropdownMenu>
                )}
              </HeaderBubble>
            )}
            {active && link && !shares && (
              <HeaderBubble key="copy-link" origin="end">
                <CopyLinkButton link={link} title={active.title} />
              </HeaderBubble>
            )}
            {/* As the page it has the one other size, so a button for it. */}
            {active && page && onFullScreenChange && !narrow && (
              // Keyed, so that the one button swaps for the other.
              <HeaderBubble key={fullScreen ? 'exit-full-screen' : 'full-screen'} origin="end">
                {fullScreen
                  ? <Button icon={CollapseIcon} aria-label="Exit full screen" title="Exit full screen" onClick={() => onFullScreenChange(false)} />
                  : <Button icon={FullScreenIcon} aria-label="Full screen" title="Full screen" onClick={() => onFullScreenChange(true)} />}
              </HeaderBubble>
            )}
            {/* Last, towards the edge it goes to. On a narrow screen the back button at the start puts it away. */}
            {beside && !narrow && (active ? (
              <HeaderBubble key="size" origin="end">
                <DropdownMenu icon={SIZE_ICONS[size]} aria-label="Pane size" caret align="end" inPlace>
                  <DropdownMenu.RadioGroup value={size} onValueChange={resize} aria-label="Pane size">
                    <DropdownMenu.RadioItem value="beside"><LayoutTwoColumnIcon aria-hidden="true" />Side by side</DropdownMenu.RadioItem>
                    {beside.onExpand && beside.onShrink && (
                      <DropdownMenu.RadioItem value="expanded"><SquareIcon aria-hidden="true" />Expanded</DropdownMenu.RadioItem>
                    )}
                    {onFullScreenChange && (
                      <DropdownMenu.RadioItem value="fullScreen"><FullScreenIcon aria-hidden="true" />Full screen</DropdownMenu.RadioItem>
                    )}
                  </DropdownMenu.RadioGroup>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item icon={PanelRightCloseIcon} onSelect={beside.onHide} removesMenu>Hide</DropdownMenu.Item>
                </DropdownMenu>
              </HeaderBubble>
            ) : (
              // With nothing shown it has no sizes to choose between, only the way to put it away.
              <HeaderBubble key="hide" origin="end">
                <Button icon={PanelRightCloseIcon} aria-label="Hide pane" title="Hide pane" onClick={beside.onHide} />
              </HeaderBubble>
            ))}
            {/* The library's button, last, where what is shown fills the window and the chat's header,
                which has it otherwise, is out of sight: it opens the list over what is shown. Named as
                the chat header's is, which it carries on from as it comes here. */}
            {(beside?.library?.onShow || beside?.library?.list) && active && !fullScreen && !narrow && (
              <HeaderBubble key="library-button" name={LIBRARY_PICKER} origin="end">
                <LibraryButton count={beside.library.count} onShow={beside.library.onShow} list={beside.library.list} />
              </HeaderBubble>
            )}
            {/* On a phone, where the back button starts the header, the way back to the page is at its far end. */}
            {narrow && lead}
            {/* As the page, the header's one primary action is at its far end. */}
            {chat}
          </span>
        </header>
      </motion.div>
      {/* With nothing shown, there is nothing to make room for: no surface, and no bar. The
          library's list is on the surface, as what is shown is, but has no header to put away. */}
      {!active && !beside?.library ? (
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      ) : (
        // Its top corners are the card's, so that they meet them with the header away.
        <motion.div
          style={{ borderTopLeftRadius: corner, borderTopRightRadius: corner }}
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-kumo-tint"
        >
          <motion.span
            style={{ opacity: lineOpacity, borderTopLeftRadius: corner, borderTopRightRadius: corner }}
            className="pointer-events-none absolute inset-0 z-10 border-t border-kumo-line"
          />
          {active && <div
            className={cn(
              'absolute top-0 left-1/2 z-10 flex -translate-x-1/2 transition-opacity duration-300 has-focus-visible:opacity-100 motion-reduce:transition-none',
              barAway && 'opacity-0',
            )}
          >
            <Grabber
              aria-label={headerShown ? 'Hide the header' : 'Show the header'}
              expanded={headerShown}
              onDragStart={() => {
                handled()
                reveal.stop()
                grabbed.current = reveal.get()
                tugged.current = false
              }}
              onDrag={(offset) => {
                if (tugged.current) return
                // A header that was all the way out and is tugged down on, as a cord is, snaps away
                // as soon as it is tugged far enough, without waiting to be let go: down is where
                // people pull, and where there is room to.
                if (grabbed.current > 0.99 && offset > TUG_AT) {
                  tugged.current = true
                  showHeader(false)
                  return
                }
                reveal.set(resistSize(grabbed.current * TUCK + offset, 0, TUCK) / TUCK)
              }}
              onDragEnd={(offset) => {
                // What was left of the gesture, after the header snapped away, is nothing.
                if (tugged.current) {
                  tugged.current = false
                  return
                }
                // Let go of after any tug down, however short, it rolls up all the same.
                if (grabbed.current > 0.99 && offset > 0) {
                  showHeader(false)
                  return
                }
                const amount = clampSize(reveal.get(), 0, 1)
                showHeader(offset > 0 ? amount > COMMITS_AT : amount > 1 - COMMITS_AT)
              }}
              onToggle={() => {
                handled()
                showHeader(!headerShown)
              }}
            />
          </div>}
          {children}
        </motion.div>
      )}
    </section>
  )
}
