import { cn } from '@cloudflare/kumo/utils'
import { ListGroup, webUrl } from '@gadgets/ui'
import { LinkSquare02Icon } from '@/components/icons'
import { ServiceLogo } from '@/components/ServiceLogo'

/** One protected resource, as its row shows it. */
export type ProtectedResourceItem = {
  key: string
  title: string
  /** Its address, which its row goes to. */
  url?: string
  service: { name: string; logoUrl?: string; color?: string }
  /** Said in place of the service's name. */
  detail?: string
  /** Quiet status pill shown at the trailing edge of the row, such as "Private". */
  badge?: string
}

/**
 * What the list shows: a resource, or a reason some are asked about (a gadget, an agent or an
 * automation on the way to them, named by `title`, and what it is to what it hangs off, `detail`),
 * with what it puts in scope under it.
 */
export type ProtectedResourceEntry =
  | { kind: 'resource'; resource: ProtectedResourceItem }
  | { kind: 'reason'; key: string; title: string; detail: string; entries: ProtectedResourceEntry[] }

/** A titled subsection of protected resources (for example, Private above everything else). */
export type ProtectedResourceSection = {
  key: string
  title: string
  /** Resource count shown quietly beside the title. */
  count?: number
  description?: string
  entries: ProtectedResourceEntry[]
}

export type ProtectedResourceListProps =
  | { entries: ProtectedResourceEntry[]; sections?: never }
  | { sections: ProtectedResourceSection[]; entries?: never }

const Resource = ({ title, url, service, detail, badge }: Omit<ProtectedResourceItem, 'key'>) => {
  const href = webUrl(url)
  const row = (
    <>
      <ServiceLogo name={service.name} src={service.logoUrl} color={service.color} small />
      <span className="flex min-w-0 flex-1 flex-col leading-snug">
        <span className="truncate font-medium text-kumo-default">{title}</span>
        <span className="truncate text-sm text-kumo-subtle">{detail ?? service.name}</span>
      </span>
      {badge && (
        <span className="shrink-0 rounded-full bg-kumo-base px-2.5 py-0.5 text-xs font-medium text-kumo-subtle ring-1 ring-kumo-line">
          {badge}
        </span>
      )}
    </>
  )
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="group flex items-center gap-3 rounded-2xl p-3 text-base hover:bg-kumo-contrast/5">
      {row}
      <LinkSquare02Icon aria-label="Opens in a new tab" className="size-4 shrink-0 text-kumo-subtle opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100" />
    </a>
  ) : (
    <div className="flex items-center gap-3 rounded-2xl p-3 text-base">{row}</div>
  )
}

// One level of the list. What a reason puts in scope hangs off a line that starts under its name.
const Entries = ({ entries, under }: { entries: ProtectedResourceEntry[]; under?: string }) => (
  <ul aria-label={under && `In scope through ${under}`} className={cn('flex flex-col', under !== undefined && 'ms-3 border-s border-kumo-line ps-2')}>
    {entries.map((entry) => entry.kind === 'resource'
      ? (
          <li key={entry.resource.key}>
            <Resource
              title={entry.resource.title}
              url={entry.resource.url}
              service={entry.resource.service}
              detail={entry.resource.detail}
              badge={entry.resource.badge}
            />
          </li>
        )
      : (
          <li key={entry.key} className="flex flex-col">
            <p className="flex flex-col px-3 pt-3 pb-1 text-base leading-snug">
              <span className="font-medium wrap-anywhere text-kumo-default">{entry.title}</span>
              <span className="text-sm text-kumo-subtle">{entry.detail}</span>
            </p>
            <Entries entries={entry.entries} under={entry.title} />
          </li>
        ))}
  </ul>
)

/**
 * What someone a workspace or gadget is shared with must be able to see with their own account:
 * each by its name, under its service's logo, linked where it has an address. Supports either a
 * single list (`entries`) or ordered subsections (`sections`).
 */
export const ProtectedResourceList = (props: ProtectedResourceListProps) => {
  if ('sections' in props && props.sections) {
    return (
      <div className="flex flex-col gap-4">
        {props.sections.map((section) => (
          <section key={section.key} aria-label={section.title} className="flex flex-col gap-1.5">
            <div className="flex min-w-0 flex-col px-1 leading-snug">
              <h3 className="flex items-center gap-1.5 text-sm font-medium text-kumo-default">
                <span>{section.title}</span>
                {section.count !== undefined && (
                  <span className="font-normal text-kumo-subtle">({section.count})</span>
                )}
              </h3>
              {section.description && (
                <p className="text-xs text-pretty text-kumo-subtle">{section.description}</p>
              )}
            </div>
            <ListGroup label={section.title}>
              <Entries entries={section.entries} />
            </ListGroup>
          </section>
        ))}
      </div>
    )
  }
  return (
    <ListGroup label="Protected resources">
      <Entries entries={props.entries} />
    </ListGroup>
  )
}
