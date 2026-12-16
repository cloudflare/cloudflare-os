import { useState, type ReactNode } from 'react'
import { Button } from '@gadgets/ui'
import type { PreflightWarningItem } from '@gadgets/workshop-shared/share-preflight-ui'
import { ServiceLogo } from '@/components/ServiceLogo'
import type { ProtectedResource } from './sharingRules'

export type ShareWarningResource = PreflightWarningItem<ProtectedResource>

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
    <div className="flex flex-col rounded-2xl bg-kumo-base shadow-xs ring-1 ring-kumo-contrast/6">
      {groups.map((group, groupIndex) => (
        <div key={group.key} className={groupIndex > 0 ? 'border-t border-kumo-line/80' : undefined}>
          {group.label && (
            <div className="px-3.5 pt-2.5 pb-1 text-xs font-medium text-kumo-subtle">{group.label}</div>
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
                <li key={item.key} className="flex items-center gap-3 px-3.5 py-3">
                  <ServiceLogo name={item.service.name} src={item.service.logoUrl} color={item.service.color} small />
                  <div className="flex min-w-0 flex-1 flex-col leading-snug">
                    <span className="break-words text-sm font-medium text-kumo-default">{item.title}</span>
                    <span className="break-words text-xs text-kumo-subtle">{subtitle}</span>
                  </div>
                  {item.status === 'private' && (
                    <span className="shrink-0 rounded-full bg-kumo-tint px-2.5 py-1 text-xs font-medium text-kumo-subtle">
                      Private
                    </span>
                  )}
                  {item.status === 'denied' && item.shareUrl && (
                    <a
                      href={item.shareUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => markOpened(item)}
                      className="inline-flex h-7 shrink-0 items-center rounded-full bg-kumo-tint px-2.5 text-xs font-medium text-kumo-default transition-colors hover:bg-kumo-contrast/10"
                    >
                      Share
                    </a>
                  )}
                  {item.status === 'unknown' && (
                    <span className="shrink-0 rounded-full bg-kumo-tint px-2.5 py-1 text-xs font-medium text-kumo-subtle">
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
        <div className="border-t border-kumo-line/60 bg-kumo-tint/50 px-3.5 py-2 text-xs text-kumo-subtle">
          Opened “{openedTitle}” in a new tab. Return here or click Check again once shared.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line/60 px-3.5 py-2.5 [&>button]:h-8 [&>button]:px-3 [&>button]:text-xs">
        {children}
        {onRecheck && (
          <Button variant="secondary" disabled={checking} onClick={() => { setOpenedTitle(undefined); onRecheck() }}>
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        )}
        <Button variant="ghost" onClick={onReview} className="ms-auto text-kumo-subtle">Review</Button>
      </div>
    </div>
  )
}
