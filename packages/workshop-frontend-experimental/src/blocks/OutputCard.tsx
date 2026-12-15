import { Badge } from '@cloudflare/kumo'
import { cn } from '@cloudflare/kumo/utils'
import { ArrowUpRight01Icon, GitBranchIcon } from '@/components/icons'
import { CARD } from '@/components/Card'
import type { FormatIconName } from '@/components/FormatIcon'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { LinkButton } from '@gadgets/ui'
import { PinTrigger, type PinSource } from './pinDrag'

export type OutputCardProps = {
  title: string
  kind: 'gadget' | 'worktree'
  /** Created in this chat and not accepted yet. */
  draft?: boolean
  /** Not accepted yet, it waits for someone to keep it, which it says. Not in a chat that keeps its changes by itself. */
  waits?: boolean
  /** What the gadget is, when its blueprint says; otherwise it reads as a gadget. */
  format?: { noun: string; icon: FormatIconName }
  /** The output's own page, so that it can be opened in another tab. */
  href?: string
  /** Opens it in place, such as beside the chat. */
  onOpen: () => void
  /** How a gadget's icon is drawn (`GadgetLook`): as its format, without it. */
  look?: GadgetLook
  /** What dragging it to the sidebar pins (`appPinSource`): nothing, without it. */
  pin?: Omit<PinSource, 'from'>
}

const caption = ({ kind, draft, format }: Pick<OutputCardProps, 'kind' | 'draft' | 'format'>) => {
  if (kind === 'worktree') return 'Worktree · Click to open its code'
  const noun = format?.noun ?? 'Gadget'
  return draft ? `New ${noun.toLowerCase()} · Click to preview` : `${noun} · Click to open`
}

/** Something the agent made that can be opened: a document, an app, a checkout of code. */
export const OutputCard = ({ title, kind, draft, waits = true, format, look, href, onOpen, pin }: OutputCardProps) => (
  <PinTrigger source={pin}>
    <LinkButton
      href={href}
      onClick={onOpen}
      className={cn(CARD, 'group flex w-fit max-w-[min(100%,28rem)] min-w-[min(100%,20rem)] items-center gap-3 p-2 pe-4 text-left text-base/5 hover:bg-kumo-tint')}
    >
      {/* A gadget's icon is drawn bare, as it is wherever else it is; a worktree's glyph is on a tile. */}
      <span data-pin-icon className={cn('grid size-14 shrink-0 place-items-center rounded-[13px] text-kumo-subtle', kind === 'worktree' && 'bg-kumo-fill')}>
        {kind === 'worktree' ? <GitBranchIcon aria-hidden="true" className="size-6" /> : <GadgetIcon {...gadgetLookOf(look, format?.icon)} large />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-kumo-default">{title}</span>
          {/* Waiting for someone to keep it, as an action card says beside its title. Without the
              ring Kumo gives a badge in a link that is pointed at: the card says that already. And
              without the height of its outline, so the title's line is as tall with it as without. */}
          {draft && waits && <Badge variant="outline" className="-my-px shrink-0 [a:hover_&]:ring-0">Waiting</Badge>}
        </span>
        <span className="truncate text-sm text-kumo-subtle">{caption({ kind, draft, format })}</span>
      </span>
      <ArrowUpRight01Icon aria-hidden="true" weight="bold" className="size-4 shrink-0 text-kumo-subtle group-hover:text-kumo-default" />
    </LinkButton>
  </PinTrigger>
)
