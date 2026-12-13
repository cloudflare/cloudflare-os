import type { ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { TONE_BG, type ChartTone } from '@/components/chartTones'
import { ArrowLeft01Icon, Cancel01Icon } from '@/components/icons'
import { SegmentBar } from '@/components/SegmentBar'
import { ServiceLogo } from '@/components/ServiceLogo'
import { Button, Dialog } from '@gadgets/ui'
import { formatCount } from './usageFigures'
import { useShowUsage, type UsageItem } from './usageShow'

type DialogHeaderProps = {
  title: ReactNode
  /** What is said under the title, each part whole on its line: the window first. */
  parts: ReactNode[]
  /** Back to the dialog it was opened from, where it was opened from one. */
  onBack?: () => void
  /** Puts every dialog away, back to the list. */
  onClose: () => void
}

/** The top of an Insights dialog: Back where it was opened from another, what it is of, the window and the rest under it, and Close. */
export const DialogHeader = ({ title, parts, onBack, onClose }: DialogHeaderProps) => (
  <header className="flex items-start gap-3 p-6 pb-4">
    {onBack && <Button variant="ghost" icon={<ArrowLeft01Icon weight="bold" />} aria-label="Back" onClick={onBack} className="-ms-2 text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />}
    <div className="flex min-w-0 flex-1 flex-col gap-1 leading-snug">
      <Dialog.Title className="flex min-w-0 items-center gap-2 text-lg font-medium text-kumo-default">{title}</Dialog.Title>
      <Dialog.Description className="flex flex-wrap gap-x-1.5 text-sm text-kumo-subtle">
        {parts.map((part, index) => (
          // Each part whole on its line, so that none breaks in the middle and leaves a word alone.
          <span key={index} className="whitespace-nowrap">
            {index > 0 && <span aria-hidden="true">· </span>}
            {part}
          </span>
        ))}
      </Dialog.Description>
    </div>
    <Button variant="ghost" icon={<Cancel01Icon weight="bold" />} aria-label="Close" onClick={onClose} className="text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default" />
  </header>
)

/** A quiet tag beside a name, as on a row elsewhere: "Admin". */
export const NameTag = ({ children }: { children: ReactNode }) => (
  <span className="shrink-0 rounded-md bg-kumo-contrast/6 px-1.5 text-xs font-normal text-kumo-subtle">{children}</span>
)

/**
 * The few figures a dialog leads with, large, each with how it moved under it where that is known
 * (a `ChangeNote`), then the rest as a quieter list of label and value.
 */
export const Figures = ({ lead, rest }: { lead: [ReactNode, ReactNode, ReactNode?][]; rest: [ReactNode, ReactNode][] }) => (
  <div className="flex flex-col gap-4">
    <dl className={cn('grid grid-cols-2 gap-x-6 gap-y-3', lead.length === 4 ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
      {lead.map(([label, value, change], index) => (
        <div key={index} className="flex min-w-0 flex-col items-start">
          <dt className="text-sm text-kumo-subtle">{label}</dt>
          <dd className="max-w-full truncate text-xl font-medium text-kumo-default tabular-nums">{value}</dd>
          {change && <dd>{change}</dd>}
        </div>
      ))}
    </dl>
    {rest.length > 0 && (
      <dl className="grid gap-x-6 sm:grid-cols-2">
        {rest.map(([label, value], index) => (
          <div key={index} className="flex min-w-0 items-baseline justify-between gap-4 border-t border-kumo-line py-1.5 text-sm">
            <dt className="shrink-0 text-kumo-subtle">{label}</dt>
            <dd className="min-w-0 truncate text-right text-kumo-default tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    )}
  </div>
)

/** One of a dialog's parts: its heading, with how many where that helps, over what it lists. */
export const Part = ({ title, count, children }: { title: string; count?: number; children: ReactNode }) => (
  <section aria-label={title} className="flex flex-col gap-2">
    <h3 className="text-sm font-medium text-kumo-default">
      {title}
      {count !== undefined && <span className="font-normal text-kumo-subtle tabular-nums"> · {formatCount(count)}</span>}
    </h3>
    {children}
  </section>
)

type RowProps = {
  start: ReactNode
  end?: ReactNode
  sub?: ReactNode
  part?: number
  whole?: number
  tone?: ChartTone
  /** The bar in parts, each in its own tone, in place of one tone: its calls by source, say. */
  segments?: { id: string; value: number; tone: ChartTone }[]
  /** What it is, shown in its own dialog on pressing it, where it can be. */
  onPress?: () => void
}

/** A row of a part, a bar under it as long as its share of the largest, where it has one; the whole row a button where it opens something. */
export const Row = ({ start, end, sub, part, whole, tone, segments, onPress }: RowProps) => {
  const content = (
    <>
      <span className="flex items-baseline justify-between gap-4">
        <span className={cn('min-w-0 truncate text-kumo-default', onPress && 'group-hover:underline')}>{start}</span>
        {end !== undefined && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{end}</span>}
      </span>
      {part !== undefined && whole !== undefined && segments && <SegmentBar segments={segments} scale={whole > 0 ? part / whole : 0} className="mt-1 h-1" />}
      {part !== undefined && whole !== undefined && tone && !segments && (
        <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-kumo-contrast/6">
          <span className={cn('block h-full rounded-full', TONE_BG[tone])} style={{ width: `${whole > 0 ? Math.max(part > 0 ? 2 : 0, (part / whole) * 100) : 0}%` }} />
        </span>
      )}
      {sub && <span className="mt-0.5 block truncate text-sm text-kumo-subtle">{sub}</span>}
    </>
  )
  return (
    <li className="border-t border-kumo-line first:border-t-0">
      {onPress
        ? <button type="button" onClick={onPress} className="group block w-full cursor-pointer rounded-sm py-2 text-left focus-visible:outline-offset-2">{content}</button>
        : <div className="py-2">{content}</div>}
    </li>
  )
}

/** A gatekeeper as a compact row of a part: its logo, its name, and what it did, at the end; the row a button where it opens the gatekeeper. */
export const VendorRow = ({ face, end, onPress }: { face: { name: string; logoUrl?: string; color?: string }; end?: ReactNode; onPress?: () => void }) => {
  const content = (
    <>
      <ServiceLogo name={face.name} src={face.logoUrl} color={face.color} tiny />
      <span className={cn('min-w-0 flex-1 truncate text-kumo-default', onPress && 'group-hover:underline')}>{face.name}</span>
      {end !== undefined && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{end}</span>}
    </>
  )
  return (
    <li className="border-t border-kumo-line first:border-t-0">
      {onPress
        ? <button type="button" onClick={onPress} className="group flex w-full cursor-pointer items-center gap-2.5 rounded-sm py-1 text-left focus-visible:outline-offset-2">{content}</button>
        : <div className="flex items-center gap-2.5 py-1">{content}</div>}
    </li>
  )
}

/** While a part's read is under way, or where it could not be read. */
export const Loading = () => <p role="status" className="appears-late text-sm text-kumo-subtle">Loading…</p>

/** What a part says where it has nothing to list. */
export const Quiet = ({ children }: { children: ReactNode }) => <p className="text-sm text-kumo-subtle">{children}</p>

const showNothing = (_item: UsageItem) => {}

/** Shows what a dialog leads to, in the dialog in turn: a dialog is drawn only under `UsageDialogs`, which shows it. */
export const useShowNext = () => useShowUsage() ?? showNothing
