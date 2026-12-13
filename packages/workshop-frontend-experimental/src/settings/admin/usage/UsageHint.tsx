import { useId, useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { Tooltip } from '@gadgets/ui'

/** How a label with more to say about it looks: dotted under, as a hint is. */
export const HINTED = 'underline decoration-current/40 decoration-dotted underline-offset-4'

type UsageHintProps = {
  hint: string
  /** Not dotted under, for a mark such as a dash whose hint says why it is one. */
  plain?: boolean
  children: ReactNode
}

/**
 * A label with a little more said about it, dotted to show there is more: said on pointing, and on
 * pressing it, as a touch screen has no pointing, until it is pressed again or put away. It is not
 * a stop on the way through the page by key, of which a view would have dozens; what reads the page
 * out reads the hint as the label's description.
 */
export const UsageHint = ({ hint, plain = false, children }: UsageHintProps) => {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <>
      <Tooltip content={hint} delay={200} open={open} onOpenChange={setOpen} closeOnClick={false}>
        <span
          aria-describedby={id}
          onClick={(event) => {
            // A row it is in, which a press would open, is left alone.
            event.stopPropagation()
            setOpen((shown) => !shown)
          }}
          className={cn('cursor-help rounded-sm', !plain && HINTED)}
        >
          {children}
        </span>
      </Tooltip>
      <span id={id} hidden>{hint}</span>
    </>
  )
}

/** A dash where a value does not apply, which says why on pointing or pressing. */
export const Dash = ({ why }: { why: string }) => <UsageHint hint={why} plain>—</UsageHint>
