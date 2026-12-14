import type { ReactNode } from 'react'
import { WarningCircle } from '@phosphor-icons/react'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import type { VendorBranding } from '../../useVendorBranding'

export type WarningResource = VendorBranding & { key: string; title: string; serviceName: string }

export const ShareWarning = ({ resources, total, onReview, children }: {
  resources: readonly WarningResource[]
  total: number
  onReview: () => void
  children: ReactNode
}) => (
  <section aria-label="Access check" role="alert" className="mt-2.5 flex flex-col gap-2.5 rounded-xl border border-kumo-line bg-kumo-tint/50 p-3 text-[12px]">
    <div className="flex items-center gap-1.5 px-0.5 text-[13px] font-medium text-kumo-default">
      <WarningCircle size={15} weight="fill" className="shrink-0 text-kumo-warning" />
      <span className="break-words">
        Can’t open {resources.length} of the {total}{' '}
        {total === 1 ? 'thing' : 'things'} it reads
      </span>
    </div>
    <div className="flex flex-col rounded-lg border border-kumo-line bg-kumo-base">
      <ul className="divide-y divide-kumo-line/60">
        {resources.map((item) => (
          <li key={item.key} className="flex items-center justify-between gap-2.5 px-3 py-2.5">
            <GatekeeperIcon
              logoUrl={item.logoUrl}
              color={item.color}
              fallbackText={item.serviceName}
              size={16}
              className="h-7 w-7 rounded-lg"
            />
            <div className="min-w-0 flex-1">
              <div className="break-words text-[13px] font-medium text-kumo-default">{item.title}</div>
              <div className="break-words text-[11.5px] text-kumo-subtle">
                Private to your account
              </div>
            </div>
            <span className="shrink-0 rounded-full bg-kumo-tint px-2 py-0.5 text-[11px] font-medium text-kumo-subtle">
              Private
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line/60 px-3 py-2.5">
        {children}
        <button
          type="button"
          onClick={onReview}
          className="ml-auto shrink-0 cursor-pointer text-[11.5px] font-medium text-kumo-subtle hover:text-kumo-default"
        >
          Review resources
        </button>
      </div>
    </div>
  </section>
)
