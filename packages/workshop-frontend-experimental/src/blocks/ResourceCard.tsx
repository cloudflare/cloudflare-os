import { cn } from '@cloudflare/kumo/utils'
import { ArrowRight01Icon, ArrowUpRight01Icon } from '@/components/icons'

/** Semantic tone mapped onto Kumo status tokens (light and dark). */
export type ResourceTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

/** One display value inside a resource card attribute or diff side. */
export type ResourceAttrValue =
  | { kind: 'text'; value: string }
  | { kind: 'badge'; label: string; tone: ResourceTone }
  | { kind: 'tags'; items: string[] }

/** One labeled row in a resource card's attribute grid: a single value or a `before → after` diff. */
export type ResourceAttribute = {
  label: string
  value: ResourceAttrValue
  before?: ResourceAttrValue
}

/**
 * Structured display projection of an opted-in action's `ActionField[]`. Purely presentational:
 * verbatim `ActionFields` stay intact in Exact request / restricted review.
 */
export type ResourceCardData = {
  /** Optional inline `data:image/*` type glyph; validated at render time before setting `img.src`. */
  iconUrl?: string
  /** Short identifier in the top bar (e.g. a ticket key). */
  key?: string
  /** Status lozenge at the end of the top bar. */
  status?: { label: string; tone: ResourceTone }
  /** Item headline; also shown in the one-line compact state. */
  title?: string
  /** Clamped plain-text summary or comment body. */
  body?: string
  /** Present when the underlying body field was truncated by the description budget. */
  bodyTruncated?: { shownBytes: number; totalBytes: number }
  /** Human-facing attributes and paired `before → after` diffs. */
  attributes: ResourceAttribute[]
}

export type ResourceItemCardProps = {
  card: ResourceCardData
  /** Fallback headline when the action carries no explicit `title` field (e.g. `addLabels`). */
  fallbackTitle: string
  /** Whether the full resource surface is showing, or folded to its one-line compact bar. */
  expanded: boolean
  onToggle: () => void
}

export type ResourceSidebarTileProps = {
  /** One-line summary of the change (e.g. "Replace text in tab Tab 1"). */
  headline: string
  /** Secondary label naming the document/item being previewed. */
  detail?: string
  /** Opens the resource preview beside the chat; absent renders a static non-interactive tile. */
  onOpen?: () => void
}

const TONE_LOZENGE: Record<ResourceTone, string> = {
  neutral: 'bg-kumo-fill text-kumo-subtle ring-1 ring-inset ring-kumo-line',
  info: 'bg-kumo-info/12 text-kumo-info',
  success: 'bg-kumo-success/12 text-kumo-success',
  warning: 'bg-kumo-warning/15 text-kumo-warning',
  danger: 'bg-kumo-danger/12 text-kumo-danger',
}

// Render-time gate: only bounded inline data images with explicit MIME delimiters ever reach an
// `<img>` src (never remote fetches, never inline SVG, never routed through ServiceLogo).
const SAFE_DATA_IMAGE = /^data:image\/(?:svg\+xml|png|jpeg|webp|gif)[;,]/i
// oxlint-disable-next-line no-control-regex -- blocking control characters in data URLs
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/
const MAX_ICON_BYTES = 8 * 1024
const encoder = new TextEncoder()

/** Returns `url` only when it is a safe, bounded inline `data:image/*` URL. */
export const safeCardIconUrl = (url: string | undefined): string | undefined => {
  if (url === undefined || !SAFE_DATA_IMAGE.test(url) || CONTROL_CHARS.test(url)) return undefined
  return encoder.encode(url).byteLength <= MAX_ICON_BYTES ? url : undefined
}

const Lozenge = ({ label, tone, muted = false }: { label: string; tone: ResourceTone; muted?: boolean }) => (
  <span
    className={cn(
      'inline-flex h-[18px] shrink-0 items-center rounded px-1.5 text-[11px] leading-none font-semibold tracking-[0.02em] uppercase whitespace-nowrap',
      muted ? 'bg-transparent text-kumo-subtle ring-1 ring-inset ring-kumo-line' : TONE_LOZENGE[tone],
    )}
  >
    {label}
  </span>
)

const CardIcon = ({ url }: { url: string | undefined }) => {
  const safeUrl = safeCardIconUrl(url)
  if (!safeUrl) return null
  return <img src={safeUrl} alt="" aria-hidden="true" className="size-4 shrink-0 rounded-[3px] object-contain" />
}

const AttrValue = ({ value, muted = false }: { value: ResourceAttrValue; muted?: boolean }) => {
  switch (value.kind) {
    case 'text':
      return value.value === ''
        ? <span className="text-xs text-kumo-subtle italic">(none)</span>
        : <span className={cn('min-w-0 wrap-anywhere', muted ? 'text-kumo-subtle line-through' : 'text-kumo-default')}>{value.value}</span>
    case 'badge':
      return <Lozenge label={value.label} tone={value.tone} muted={muted} />
    case 'tags':
      if (value.items.length === 0) return <span className="text-xs text-kumo-subtle italic">(none)</span>
      return (
        <span className="flex flex-wrap items-center gap-1">
          {value.items.map((item, index) => (
            <span
              key={index}
              className={cn(
                'inline-flex h-5 max-w-full items-center truncate rounded bg-kumo-base px-1.5 text-xs ring-1 ring-inset ring-kumo-line',
                muted ? 'text-kumo-subtle line-through' : 'text-kumo-default',
              )}
            >
              {item}
            </span>
          ))}
        </span>
      )
  }
}

/**
 * Glanceable representation of an external resource item inside an `ActionCard`, drawn with Kumo
 * tokens. Starts expanded for the first item card in a turn and compact (one line with type icon,
 * headline, and status lozenge) for subsequent cards; clicking toggles between the two.
 */
export const ResourceItemCard = ({ card, fallbackTitle, expanded, onToggle }: ResourceItemCardProps) => {
  const headline = card.title || fallbackTitle
  const hasDetails = card.body !== undefined || card.attributes.length > 0 || (card.key !== undefined && card.title !== undefined)

  if (!expanded) {
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={onToggle}
        className="group flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1.5 rounded-[14px] bg-kumo-tint px-3 py-2.5 text-left hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring sm:flex-nowrap"
      >
        <CardIcon url={card.iconUrl} />
        {card.key && (
          <span className="shrink-0 text-[13px]/4 font-medium text-kumo-subtle tabular-nums">{card.key}</span>
        )}
        <span className="order-last min-w-0 basis-full wrap-anywhere text-sm/5 font-medium text-kumo-default sm:order-none sm:flex-1 sm:basis-auto sm:truncate">
          {headline}
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-2 sm:ms-0">
          {card.status && <Lozenge label={card.status.label} tone={card.status.tone} />}
          <ArrowRight01Icon
            aria-hidden="true"
            weight="bold"
            className="size-3 shrink-0 text-kumo-subtle transition-transform group-hover:text-kumo-default motion-reduce:transition-none"
          />
        </span>
      </button>
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-[14px] bg-kumo-tint px-3.5 py-3">
      {(card.iconUrl || card.key || card.status || hasDetails) && (
        <div className="flex min-w-0 items-center gap-1.5 text-[13px]/4 text-kumo-subtle">
          <CardIcon url={card.iconUrl} />
          {card.key && <span className="min-w-0 truncate font-medium tabular-nums">{card.key}</span>}
          <span className="flex-1" />
          {card.status && <Lozenge label={card.status.label} tone={card.status.tone} />}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={true}
              aria-label="Collapse item card"
              onClick={onToggle}
              className="-me-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-kumo-subtle hover:bg-kumo-base hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
            >
              <ArrowRight01Icon aria-hidden="true" weight="bold" className="size-3 rotate-90" />
            </button>
          )}
        </div>
      )}
      {card.title && (
        <p className="text-[15px]/5 font-semibold wrap-anywhere text-kumo-default">{card.title}</p>
      )}
      {card.body !== undefined && card.body !== '' && (
        <div className="flex flex-col gap-1">
          <p className="line-clamp-3 text-sm/5 whitespace-pre-wrap wrap-anywhere text-kumo-default">
            {card.body}
          </p>
          {card.bodyTruncated && (
            <p className="text-xs text-kumo-subtle">
              Showing {card.bodyTruncated.shownBytes.toLocaleString('en')} of {card.bodyTruncated.totalBytes.toLocaleString('en')} bytes
            </p>
          )}
        </div>
      )}
      {card.attributes.length > 0 && (
        <>
          {(card.title || (card.body !== undefined && card.body !== '')) && <div className="my-0.5 h-px bg-kumo-line" />}
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]/4.5">
            {card.attributes.map((attr, index) => (
              <div key={index} className="contents">
                <dt className="text-kumo-subtle">{attr.label}</dt>
                <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {attr.before ? (
                    <>
                      <span className="sr-only">Changed from</span>
                      <AttrValue value={attr.before} muted />
                      <span aria-hidden="true" className="text-xs text-kumo-subtle">→</span>
                      <span className="sr-only">to</span>
                      <AttrValue value={attr.value} />
                    </>
                  ) : (
                    <AttrValue value={attr.value} />
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  )
}

/**
 * Compact clickable summary tile inside an `ActionCard` for resources whose full live preview opens
 * beside the chat (`AsidePane` / `ConnectionPreview`), such as Google Docs, Sheets, and Slides.
 */
export const ResourceSidebarTile = ({ headline, detail, onOpen }: ResourceSidebarTileProps) => {
  const body = (
    <>
      <span
        aria-hidden="true"
        className="flex h-11 w-[34px] shrink-0 flex-col gap-[3px] rounded-[4px] bg-kumo-base px-[5px] py-1.5 ring-1 ring-inset ring-kumo-line"
      >
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-3/5 rounded-full bg-kumo-danger/70" />
        <span className="block h-[2px] w-full rounded-full bg-kumo-subtle/40" />
        <span className="block h-[2px] w-4/5 rounded-full bg-kumo-success/75" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-[13px]/4.5 text-kumo-subtle">
        <span className="truncate text-sm/5 font-medium text-kumo-default">{headline}</span>
        {detail && <span className="truncate">{detail}</span>}
      </span>
      {onOpen && (
        <ArrowUpRight01Icon
          aria-hidden="true"
          weight="bold"
          className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default"
        />
      )}
    </>
  )

  if (!onOpen) {
    return (
      <div className="flex items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5">
        {body}
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-[14px] bg-kumo-tint px-3 py-2.5 text-left hover:bg-kumo-fill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
    >
      {body}
    </button>
  )
}
