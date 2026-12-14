import type { ReactNode } from 'react'
import { Button } from '@gadgets/ui'
import { ServiceLogo } from '@/components/ServiceLogo'
import type { ProtectedResource } from './sharingRules'

export const ShareWarning = ({ resources, onReview, children }: {
  resources: readonly ProtectedResource[]
  onReview: () => void
  children: ReactNode
}) => (
  <div className="flex flex-col rounded-2xl bg-kumo-base shadow-xs ring-1 ring-kumo-contrast/6">
    <ul className="divide-y divide-kumo-line/60">
      {resources.map((item) => (
        <li key={item.key} className="flex items-center gap-3 px-3.5 py-3">
          <ServiceLogo name={item.service.name} src={item.service.logoUrl} color={item.service.color} small />
          <div className="flex min-w-0 flex-1 flex-col leading-snug">
            <span className="break-words text-sm font-medium text-kumo-default">{item.title}</span>
            <span className="break-words text-xs text-kumo-subtle">Private to your account</span>
          </div>
          <span className="shrink-0 rounded-full bg-kumo-tint px-2.5 py-1 text-xs font-medium text-kumo-subtle">
            Private
          </span>
        </li>
      ))}
    </ul>
    <div className="flex flex-wrap items-center gap-2 border-t border-kumo-line/60 px-3.5 py-2.5 [&>button]:h-8 [&>button]:px-3 [&>button]:text-xs">
      {children}
      <Button variant="ghost" onClick={onReview} className="ms-auto text-kumo-subtle">Review</Button>
    </div>
  </div>
)
