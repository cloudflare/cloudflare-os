import type { ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { TONE_BG, type ChartTone } from '@/components/chartTones'
import { Cancel01Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { Button, Dialog } from '@gadgets/ui'
import { formatCount } from './usageFigures'

type DialogHeaderProps = {
  title: ReactNode
  /** What is said under the title, each part whole on its line: the window first. */
  parts: ReactNode[]
  onClose: () => void
}

/** The top of an Insights dialog: what it is of, the window and the rest under it, and Close. */
export const DialogHeader = ({ title, parts, onClose }: DialogHeaderProps) => (
  <header className="flex items-start gap-3 p-6 pb-4">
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

/** The few figures a dialog leads with, large, then the rest as a quieter list of label and value. */
export const Figures = ({ lead, rest }: { lead: [ReactNode, ReactNode][]; rest: [ReactNode, ReactNode][] }) => (
  <div className="flex flex-col gap-4">
    <dl className={cn('grid grid-cols-2 gap-x-6 gap-y-3', lead.length === 4 ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
      {lead.map(([label, value], index) => (
        <div key={index} className="flex min-w-0 flex-col">
          <dt className="text-sm text-kumo-subtle">{label}</dt>
          <dd className="truncate text-xl font-medium text-kumo-default tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
    <dl className="grid gap-x-6 sm:grid-cols-2">
      {rest.map(([label, value], index) => (
        <div key={index} className="flex min-w-0 items-baseline justify-between gap-4 border-t border-kumo-line py-1.5 text-sm">
          <dt className="shrink-0 text-kumo-subtle">{label}</dt>
          <dd className="min-w-0 truncate text-right text-kumo-default tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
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

type RowProps = { start: ReactNode; end?: ReactNode; sub?: ReactNode; part?: number; whole?: number; tone?: ChartTone }

/** A row of a part, a bar under it as long as its share of the largest, where it has one. */
export const Row = ({ start, end, sub, part, whole, tone }: RowProps) => (
  <li className="border-t border-kumo-line py-2 first:border-t-0">
    <span className="flex items-baseline justify-between gap-4">
      <span className="min-w-0 truncate text-kumo-default">{start}</span>
      {end !== undefined && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{end}</span>}
    </span>
    {part !== undefined && whole !== undefined && tone && (
      <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-kumo-contrast/6">
        <span className={cn('block h-full rounded-full', TONE_BG[tone])} style={{ width: `${whole > 0 ? Math.max(part > 0 ? 2 : 0, (part / whole) * 100) : 0}%` }} />
      </span>
    )}
    {sub && <span className="mt-0.5 block truncate text-sm text-kumo-subtle">{sub}</span>}
  </li>
)

/** A gatekeeper as a compact row of a part: its logo, its name, and what it did, at the end. */
export const VendorRow = ({ face, end }: { face: { name: string; logoUrl?: string; color?: string }; end?: ReactNode }) => (
  <li className="flex items-center gap-2.5 border-t border-kumo-line py-1 first:border-t-0">
    <ServiceLogo name={face.name} src={face.logoUrl} color={face.color} tiny />
    <span className="min-w-0 flex-1 truncate text-kumo-default">{face.name}</span>
    {end !== undefined && <span className="shrink-0 text-sm text-kumo-subtle tabular-nums">{end}</span>}
  </li>
)

/** What a part says where it has nothing to list. */
export const Quiet = ({ children }: { children: ReactNode }) => <p className="text-sm text-kumo-subtle">{children}</p>
