import { Collapsible } from '@cloudflare/kumo/primitives/collapsible'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowRight01Icon } from '@/components/icons'
import '@/components/Disclosure.css'

export type StorageNoticeProps = {
  /**
   * How far the workspace's storage has filled: filling up, with nothing refused yet; too full to
   * take new large files; or too full for an agent to run.
   */
  level: 'filling' | 'nearlyFull' | 'full'
  /** How much of what the workspace can store it does, from 0 to 1. */
  fraction: number
  /** The same in words: "7.4 of 10 GB used". */
  used: string
  /** What it has come to, in a few words. */
  title: string
  /** What no longer works there, and what to do about it. */
  description: string
  /** Open to the description, which it is not to start with. */
  open: boolean
  onToggle: () => void
}

/**
 * That a workspace's storage is filling up, on one line: a meter of how full it is, what that has
 * come to, and how much is used. It opens to what no longer works there and the way on, on the
 * same surface, as wide as its line. The meter is the colour of a caution until something is
 * refused, and of what went wrong from then on. It is for the eye only: the line says the same in
 * words.
 */
export const StorageNotice = ({ level, fraction, used, title, description, open, onToggle }: StorageNoticeProps) => (
  <Collapsible.Root
    open={open}
    onOpenChange={(next) => next !== open && onToggle()}
    className="mx-auto flex w-fit max-w-full flex-col rounded-[17px] bg-kumo-elevated text-left text-sm text-kumo-subtle shadow-sm ring ring-kumo-hairline"
  >
    <Collapsible.Trigger className="group flex max-w-full cursor-pointer items-center gap-2 rounded-full py-1.5 ps-3 pe-2.5 text-left outline-offset-2 hover:text-kumo-default">
      <span aria-hidden="true" className="h-1.5 w-9 shrink-0 overflow-hidden rounded-full bg-kumo-fill">
        <span
          className={cn('block h-full rounded-full', level === 'filling' ? 'bg-kumo-warning' : 'bg-kumo-danger')}
          style={{ width: `${Math.round(fraction * 100)}%` }}
        />
      </span>
      <span className="min-w-0 truncate">
        <span className="font-medium text-kumo-default">{title}</span>
        <span aria-hidden="true"> · </span>
        <span className="sr-only">: </span>
        {used}
      </span>
      <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 shrink-0 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none" />
    </Collapsible.Trigger>
    <Collapsible.Panel className="disclosure-panel">
      {/* As wide as the line that opens it, whatever it has to say: it adds nothing to the width. */}
      <p className="w-0 min-w-full px-3 pt-0.5 pb-2.5 text-kumo-default">{description}</p>
    </Collapsible.Panel>
  </Collapsible.Root>
)
