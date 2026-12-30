import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { CardGridMotion } from './cardGridMotion'

export type CardGridGroup = {
  /** Which group it is, from one render to the next. */
  key: string
  /** What its cards have in common, such as when they were: "Today", "Starred". Shown over them. */
  label: string
  /** Its label is for a screen reader alone: for one that says no more than what is around it, such as the tab it is on. */
  labelHidden?: boolean
  cards: Array<{ key: string; content: ReactNode }>
  /** Lets its cards be put in another order, giving the keys in the new one. */
  onReorder?: (keys: string[]) => void
}

export type CardGridProps = {
  groups: CardGridGroup[]
  /**
   * Two cards to a line, and one where two would be too narrow, for cards laid out along a line as
   * a row is: a picture, what it is, and a button of their own at the end.
   */
  wide?: boolean
  /**
   * Three to a line on a page's width, and two on a narrow screen, for cards that open with a
   * picture of what they are (`TemplateCard`), which a small card has no room for.
   */
  large?: boolean
  /**
   * Icon tiles in the Start Page's style (5–6 across on desktop, 3 on narrow screens): compact
   * borderless tiles for Workspaces and Library.
   */
  tiles?: boolean
  /** Whether cards animate as they move or arrive (default `true`; disable during live search). */
  animated?: boolean
}

const Group = ({ label, labelHidden, cards, onReorder, wide, large, tiles }: Omit<CardGridGroup, 'key'> & { wide: boolean; large: boolean; tiles: boolean }) => {
  const id = useId()
  return (
    <section
      aria-labelledby={id}
      className={cn(
        'flex flex-col',
        tiles ? 'gap-1 rounded-3xl bg-kumo-tint p-2' : 'gap-2',
      )}
    >
      {/* Shown, unlike a `GroupedList`'s: cards run on along a line, so nothing else sets one group apart from the next. */}
      <h2
        id={id}
        className={labelHidden ? 'sr-only' : cn('text-sm text-kumo-subtle', tiles ? 'px-3.5 pt-2.5 pb-1' : 'px-1.5 font-medium')}
      >
        {label}
      </h2>
      {/*
        As many to a line as fit, all as wide as each other, and as tall as the tallest on their
        line. Wide ones are half the line less half the gap at least, so that no more than two fit,
        and only one once that half is under 20rem.
      */}
      <div
        className={cn(
          'grid',
          tiles
            ? 'grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-1.5 max-sm:grid-cols-3'
            : 'gap-3',
          !tiles && (
            wide
              ? 'grid-cols-[repeat(auto-fill,minmax(min(100%,max(20rem,calc(50%-0.375rem))),1fr))]'
              : large
                ? 'grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] max-sm:grid-cols-2'
                : 'grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))]'
          ),
        )}
      >
        {cards.map(({ key, content }) => (
          <div
            key={key}
            data-card={key}
            // Its drags are the grid's, which a drag to pin it (`PinTrigger`) leaves alone.
            data-reorderable={onReorder ? true : undefined}
            className={cn(
              'flex min-w-0 flex-col *:flex-1 data-lifted:ring-1 data-lifted:ring-kumo-line',
              tiles ? 'rounded-2xl' : 'rounded-3xl',
              onReorder && 'select-none [-webkit-touch-callout:none]',
            )}
          >
            {content}
          </div>
        ))}
      </div>
    </section>
  )
}

/**
 * What `GroupedList` lists a row each, as a card each: every group under its label, its cards in
 * lines. A card that has another place after a change slides there, and one that arrives fades in.
 *
 * A group with `onReorder` can have its cards dragged with a mouse, held and dragged with a finger,
 * or moved a place at a time with Alt and an arrow key from anything focused in a card: left and
 * right along the line, up and down to the line above or below.
 */
export const CardGrid = ({ groups, wide = false, large = false, tiles = false, animated = true }: CardGridProps) => {
  const gridRef = useRef<HTMLDivElement>(null)
  const motionRef = useRef<CardGridMotion>(undefined)
  const [announcement, setAnnouncement] = useState('')

  useLayoutEffect(() => {
    if (!animated) return
    const motion = new CardGridMotion(gridRef.current!, setAnnouncement)
    motionRef.current = motion
    return () => {
      motion.destroy()
      motionRef.current = undefined
    }
  }, [animated])

  // After every render, from where React has put the cards.
  useLayoutEffect(() => {
    if (!animated) return
    motionRef.current?.sync(groups.map(({ key, cards, onReorder }) => ({ key, cards: cards.map((card) => card.key), reorder: onReorder })))
  })

  return (
    // What the cards are laid out against, so nothing between it and them is positioned. Not
    // anchored to by the page's scrolling: when a card moves, the browser would scroll to keep it
    // in place, when it is drawn where it was until it has moved.
    <div ref={gridRef} className={cn('relative flex flex-col [overflow-anchor:none]', tiles ? 'gap-3' : 'gap-6')}>
      {groups.map(({ key, label, labelHidden, cards, onReorder }) => <Group key={key} label={label} labelHidden={labelHidden} cards={cards} onReorder={onReorder} wide={wide} large={large} tiles={tiles} />)}
      <span role="status" className="sr-only">{announcement}</span>
    </div>
  )
}
