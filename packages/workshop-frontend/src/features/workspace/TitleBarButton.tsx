import { forwardRef, type ComponentProps, type ReactNode } from 'react'
import { Tooltip } from '@cloudflare/kumo'

type TitleBarButtonProps = Omit<ComponentProps<'button'>, 'children'> & {
  /** The accessible name, also shown as the tooltip. */
  label: string
  /** A toggle's state, drawn as a pressed button. */
  pressed?: boolean
  children: ReactNode
}

const CLASS_NAME = [
  'flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-kumo-subtle transition-colors',
  'hover:bg-kumo-tint hover:text-kumo-default data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default',
  'aria-pressed:text-kumo-strong disabled:cursor-not-allowed disabled:opacity-40',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
].join(' ')

/**
 * A 28px icon button of the workspace's title bar and pane toolbars, named by a tooltip. Spreads
 * the rest and forwards its ref, so a menu can use it as its trigger.
 */
const TitleBarButton = forwardRef<HTMLButtonElement, TitleBarButtonProps>(
  ({ label, pressed, className, children, ...rest }, ref) => (
    <Tooltip
      content={label}
      side="bottom"
      render={(
        <button
          ref={ref}
          type="button"
          aria-label={label}
          aria-pressed={pressed}
          className={`${CLASS_NAME} ${className ?? ''}`}
          {...rest}
        >
          {children}
        </button>
      )}
    />
  ),
)
TitleBarButton.displayName = 'TitleBarButton'

export default TitleBarButton
