import { useState, type ReactNode } from 'react'
import { WarningCircle } from '@phosphor-icons/react'
import type { PreflightWarningItem } from '@gadgets/workshop-shared/share-preflight-ui'
import { GatekeeperIcon } from '../../components/GatekeeperIcon'
import type { VendorBranding } from '../../useVendorBranding'

export type WarningResource = VendorBranding & { key: string; title: string; serviceName: string }
export type ShareWarningResource = PreflightWarningItem<WarningResource>

export const ShareWarning = ({ resources, checking = false, onRecheck, onReview, children }: {
  resources: readonly ShareWarningResource[]
  checking?: boolean
  onRecheck?: () => void
  onReview: () => void
  children: ReactNode
}) => {
  const [openedKeys, setOpenedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [openedTitle, setOpenedTitle] = useState<string>()
  const markOpened = (item: ShareWarningResource) => {
    setOpenedKeys((prev) => new Set(prev).add(item.key))
    setOpenedTitle(item.title)
  }

  const denied = resources.filter((item) => item.status !== 'unknown')
  const unverified = resources.filter((item) => item.status === 'unknown')
  const groups = [
    { key: 'denied', label: unverified.length > 0 ? 'Can’t open' : undefined, items: denied },
    { key: 'unverified', label: 'Couldn’t verify', items: unverified },
  ].filter((group) => group.items.length > 0)

  return (
    <section aria-label="Access check" role="alert" className="mt-2.5 flex flex-col gap-2.5 rounded-xl border border-kumo-line bg-kumo-tint/50 p-3 text-[12px]">
      <div className="flex items-center gap-1.5 px-0.5 text-[13px] font-medium text-kumo-default">
        <WarningCircle size={15} weight="fill" className="shrink-0 text-kumo-warning" />
        <span className="break-words">
          {resources.length === 1 ? 'Can’t open it without access to this' : 'Can’t open it without access to these'}
        </span>
      </div>
      <div className="flex flex-col rounded-lg border border-kumo-line bg-kumo-base">
        {groups.map((group, groupIndex) => (
          <div key={group.key} className={groupIndex > 0 ? 'border-t border-kumo-line/80' : undefined}>
            {group.label && (
              <div className="px-3 pt-2 pb-1 text-[11px] font-medium text-kumo-subtle">{group.label}</div>
            )}
            <ul className="divide-y divide-kumo-line/60">
              {group.items.map((item) => {
                const opened = openedKeys.has(item.key)
                const subtitle = item.status === 'private'
                  ? 'Private to your account'
                  : item.status === 'denied'
                    ? (opened ? 'Doesn’t have access · Opened in new tab' : 'Doesn’t have access')
                    : 'Couldn’t verify access'
                return (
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
                      <div className="break-words text-[11.5px] text-kumo-subtle">{subtitle}</div>
                    </div>
                    {item.status === 'private' && (
                      <span className="shrink-0 rounded-full bg-kumo-tint px-2 py-0.5 text-[11px] font-medium text-kumo-subtle">
                        Private
                      </span>
                    )}
                    {item.status === 'denied' && item.shareUrl && (
                      <a
                        href={item.shareUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={() => markOpened(item)}
                        className="inline-flex h-6 shrink-0 items-center rounded-full bg-kumo-tint px-2.5 text-[11px] font-medium text-kumo-default transition-colors hover:bg-kumo-contrast/10"
                      >
                        Share
                      </a>
                    )}
                    {item.status === 'unknown' && (
                      <span className="shrink-0 rounded-full bg-kumo-tint px-2 py-0.5 text-[11px] font-medium text-kumo-subtle">
                        Unverified
                      </span>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
        {openedTitle && (
          <div className="border-t border-kumo-line/60 bg-kumo-tint/50 px-3 py-2 text-[11.5px] text-kumo-subtle">
            Opened “{openedTitle}” in a new tab. Return here or click Check again once shared.
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line/60 px-3 py-2.5">
          {children}
          {onRecheck && (
            <button
              type="button"
              disabled={checking}
              onClick={() => { setOpenedTitle(undefined); onRecheck() }}
              className="shrink-0 cursor-pointer rounded-md border border-kumo-line bg-kumo-base px-2.5 py-1 text-[11.5px] font-medium text-kumo-default hover:bg-kumo-tint disabled:cursor-not-allowed disabled:opacity-50"
            >
              {checking ? 'Checking…' : 'Check again'}
            </button>
          )}
          <button
            type="button"
            onClick={onReview}
            className="ml-auto shrink-0 cursor-pointer text-[11.5px] font-medium text-kumo-subtle hover:text-kumo-default"
          >
            Review
          </button>
        </div>
      </div>
    </section>
  )
}
