import { Badge } from '@cloudflare/kumo'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowUpRight01Icon, PlugSocketIcon } from '@/components/icons'
import { CARD } from '@/components/Card'
import { ServiceLogo } from '@/components/ServiceLogo'

export type ConnectionPreviewCardProps = {
  /** What is drawn: the item's name, or the connection's. */
  title: string
  /** The service it goes through, as it is drawn, where that is known. */
  service?: { name: string; logoUrl?: string; color?: string }
  /** A change of the chat's to it waits to be decided, which the preview shows marked. */
  hasPending?: boolean
  /** Shows it beside the chat, as its service's own code draws it. */
  onOpen: () => void
}

/**
 * What a turn read or changed through a connection that draws it, such as a Google Doc: opens it
 * beside the chat, read-only, with the changes waiting on it marked. Drawn as an output's card is.
 */
export const ConnectionPreviewCard = ({ title, service, hasPending, onOpen }: ConnectionPreviewCardProps) => (
  <button
    type="button"
    onClick={onOpen}
    className={cn(CARD, 'group flex w-fit max-w-[min(100%,28rem)] min-w-[min(100%,20rem)] cursor-pointer items-center gap-3 p-2 pe-4 text-left text-base/5 hover:bg-kumo-tint')}
  >
    {service
      ? <span className="grid size-14 shrink-0 place-items-center"><ServiceLogo name={service.name} src={service.logoUrl} color={service.color} /></span>
      : (
        <span className="grid size-14 shrink-0 place-items-center rounded-[13px] bg-kumo-fill text-kumo-subtle">
          <PlugSocketIcon aria-hidden="true" className="size-6" />
        </span>
      )}
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate font-medium text-kumo-default">{title}</span>
        {/* As an output's card says Waiting: without the ring a badge gets in what is pointed at, nor its outline's height. */}
        {hasPending && <Badge variant="outline" className="-my-px shrink-0 [button:hover_&]:ring-0">Pending changes</Badge>}
      </span>
      <span className="truncate text-sm text-kumo-subtle">{service ? `${service.name} · Click to preview` : 'Click to preview'}</span>
    </span>
    <ArrowUpRight01Icon aria-hidden="true" weight="bold" className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default" />
  </button>
)
