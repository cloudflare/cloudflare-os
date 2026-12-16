import { motion } from 'motion/react'
import { cn } from '@cloudflare/kumo/utils'
import { type ListViewMode, useMotionTransition } from '@gadgets/ui'
import { GridViewIcon, ViewAgendaIcon } from './icons'

export type ViewModeToggleProps = {
  value: ListViewMode
  onChange: (mode: ListViewMode) => void
  className?: string
}

const THUMB_SPRING = { type: 'spring', stiffness: 520, damping: 34, mass: 0.8 } as const

const OPTIONS: Array<{ value: ListViewMode; label: string; Icon: typeof GridViewIcon }> = [
  { value: 'cards', label: 'Grid view', Icon: GridViewIcon },
  { value: 'list', label: 'List view', Icon: ViewAgendaIcon },
]

/**
 * A pill-shaped segmented toggle between card/grid and list views with a spring-animated sliding
 * thumb, sized to sit inline with a full-width `SearchField` and primary `+ New` button.
 */
export const ViewModeToggle = ({ value, onChange, className }: ViewModeToggleProps) => {
  const transition = useMotionTransition(THUMB_SPRING)
  return (
    <div
      role="radiogroup"
      aria-label="View"
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          const next: ListViewMode = value === 'cards' ? 'list' : 'cards'
          onChange(next)
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${next}"]`)?.focus()
        }
      }}
      className={cn(
        'relative flex h-(--control-size) shrink-0 items-center rounded-full bg-kumo-fill p-0.5 ring-1 ring-kumo-line',
        className,
      )}
    >
      <motion.span
        aria-hidden="true"
        initial={false}
        animate={{ x: value === 'list' ? '100%' : '0%' }}
        transition={transition}
        className="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-8.5 rounded-full bg-kumo-base shadow-xs ring-1 ring-kumo-line forced-colors:hidden"
      />
      {OPTIONS.map(({ value: option, label, Icon }) => {
        const selected = option === value
        return (
          <button
            key={option}
            type="button"
            role="radio"
            data-mode={option}
            aria-checked={selected}
            aria-label={label}
            title={label}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option)}
            className={cn(
              'relative z-10 grid h-full w-8.5 cursor-pointer place-items-center rounded-full text-(length:--control-text) outline-none transition-colors focus-visible:ring-2 focus-visible:ring-kumo-focus forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-offset-2 forced-colors:aria-checked:bg-[Highlight] forced-colors:aria-checked:text-[HighlightText] [&>svg]:size-[1.125em]',
              selected ? 'text-kumo-default' : 'text-kumo-subtle hover:text-kumo-default',
            )}
          >
            <Icon aria-hidden="true" />
          </button>
        )
      })}
    </div>
  )
}
