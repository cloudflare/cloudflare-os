import { cn } from '@cloudflare/kumo/utils'
import { Button, ListGroup, Tag, Tooltip, webUrl } from '@gadgets/ui'
import { Delete02Icon, LinkSquare02Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'
import { RowAction } from './RowAction'

/** One protected resource, as its row shows it. */
export type ProtectedResourceItem = {
  key: string
  title: string
  /** Its address, which its row goes to. */
  url?: string
  /** False when the resource cannot be removed (e.g. ambient-only connections). Defaults to true. */
  removable?: boolean
  service: { name: string; logoUrl?: string; color?: string }
  /** Said in place of the service's name. */
  detail?: string
  /** The whole of what `detail` shortens, shown over it. */
  detailInFull?: string
}

/**
 * What the list shows: a resource, or a reason some are asked about (a gadget, an agent or an
 * automation on the way to them, named by `title`, and what it is to what it hangs off, `detail`),
 * with what it puts in scope under it.
 */
export type ProtectedResourceEntry =
  | { kind: 'resource'; resource: ProtectedResourceItem }
  | { kind: 'reason'; key: string; title: string; detail: string; entries: ProtectedResourceEntry[] }

export type ProtectedResourceListProps = {
  entries: ProtectedResourceEntry[]
  /** Optional heading above the group, with its count and subtitle. */
  heading?: { title: string; count?: number; description?: string }
  /** Removes a resource from the workspace, keyed by `ProtectedResourceItem.key`. */
  onRemove?: (key: string) => void
}

const Resource = ({
  item: { key, title, url, removable = true, service, detail, detailInFull },
  onRemove,
}: {
  item: ProtectedResourceItem
  onRemove?: (key: string) => void
}) => {
  const href = webUrl(url)
  const shown = <span className="truncate text-sm text-kumo-subtle">{detail ?? service.name}</span>
  const row = (
    <>
      <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} small />
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="truncate font-medium text-kumo-default">{title}</span>
        {detailInFull ? <Tooltip content={detailInFull}>{shown}</Tooltip> : shown}
      </span>
    </>
  )
  const content = href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={cn(
        'flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-3 text-base',
        onRemove ? 'focus-visible:ring-2 focus-visible:ring-kumo-focus focus-visible:outline-none' : 'group hover:bg-kumo-contrast/5',
      )}
    >
      {row}
      <LinkSquare02Icon aria-label="Opens in a new tab" className="size-4 shrink-0 text-kumo-subtle opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 group-has-focus-visible:opacity-100 pointer-coarse:opacity-100" />
    </a>
  ) : (
    <div className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl p-3 text-base">{row}</div>
  )
  if (!onRemove) return content
  return (
    <div className="group flex items-center gap-1 rounded-2xl pr-1.5 hover:bg-kumo-contrast/5 has-focus-visible:bg-kumo-contrast/5">
      {content}
      {removable ? (
        <RowAction>
          <Tooltip content="Remove from workspace">
            <Button
              variant="ghost"
              icon={Delete02Icon}
              aria-label={`Remove ${title} from workspace`}
              className="text-kumo-subtle hover:text-kumo-danger focus-visible:text-kumo-danger"
              onClick={() => onRemove(key)}
            />
          </Tooltip>
        </RowAction>
      ) : (
        <Tag className="me-1.5 shrink-0">Always included</Tag>
      )}
    </div>
  )
}

// One level of the list. What a reason puts in scope hangs off a line that starts under its name.
const Entries = ({ entries, under, onRemove }: {
  entries: ProtectedResourceEntry[]
  under?: string
  onRemove?: (key: string) => void
}) => (
  <ul aria-label={under && `In scope through ${under}`} className={cn('flex flex-col', under !== undefined && 'ms-3 border-s border-kumo-line ps-2')}>
    {entries.map((entry) => entry.kind === 'resource'
      ? <li key={entry.resource.key}><Resource item={entry.resource} onRemove={onRemove} /></li>
      : (
          <li key={entry.key} className="flex flex-col">
            <p className="flex flex-col px-3 pt-3 pb-1 text-base leading-snug">
              <span className="font-medium wrap-anywhere text-kumo-default">{entry.title}</span>
              <span className="text-sm text-kumo-subtle">{entry.detail}</span>
            </p>
            <Entries entries={entry.entries} under={entry.title} onRemove={onRemove} />
          </li>
        ))}
  </ul>
)

/**
 * What someone a workspace or gadget is shared with must be able to see with their own account:
 * each by its name, under its service's logo, linked where it has an address.
 */
export const ProtectedResourceList = ({ entries, heading, onRemove }: ProtectedResourceListProps) => (
  <div className="flex flex-col gap-1.5">
    {heading && (
      <div className="flex min-w-0 flex-col px-3 leading-snug">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-kumo-default">
          <span>{heading.title}</span>
          {heading.count !== undefined && (
            <span className="font-normal text-kumo-subtle">({heading.count})</span>
          )}
        </h3>
        {heading.description && (
          <p className="text-xs text-pretty text-kumo-subtle">{heading.description}</p>
        )}
      </div>
    )}
    <ListGroup label={heading?.title ?? 'Protected resources'}>
      <Entries entries={entries} onRemove={onRemove} />
    </ListGroup>
  </div>
)
