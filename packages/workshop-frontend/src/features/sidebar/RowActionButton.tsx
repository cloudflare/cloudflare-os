import type { ComponentProps } from 'react'

/** A 20px icon button among a sidebar row's hover actions. Spreads the rest, so a menu can use it as its trigger. */
const RowActionButton = ({ label, className, children, ...rest }: ComponentProps<'button'> & { label: string }) => (
  <button
    type="button"
    aria-label={label}
    className={[
      'flex size-5 cursor-pointer items-center justify-center rounded text-kumo-subtle transition-colors',
      'hover:bg-kumo-fill hover:text-kumo-default data-[popup-open]:bg-kumo-fill data-[popup-open]:text-kumo-default',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
      className ?? '',
    ].join(' ')}
    {...rest}
  >
    {children}
  </button>
)

export default RowActionButton
