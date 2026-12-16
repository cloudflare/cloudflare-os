import { Badge } from '@cloudflare/kumo'
import { Copy01Icon, Delete02Icon, MoreHorizontalIcon, PenIcon } from '@/components/icons'
import { ConfirmMenu, DropdownMenu, LIST_ACTION, Tag } from '@gadgets/ui'

export type ModelListItemProps = {
  /** What the model is called. */
  name: string
  /** What its provider knows it as, where that is not its name. */
  id: string
  /** The deployment provides it, rather than the user having added it. */
  builtIn?: boolean
  /** It judges rather than chats (a decision model): a gadget can be given it, and it is never a default. */
  decides?: boolean
  /** What it is used for by default: answering, the quick tasks, or both. */
  roles?: ('default' | 'quick')[]
  /** Opens it to be changed, where it is the user's. */
  onEdit?: () => void
  /** Opens another like it to be added, with the same key, where it is the user's. */
  onDuplicate?: () => void
  /** Removes it from the user's models, where it is theirs to remove. Asked for twice. */
  onRemove?: () => void
  /** Removing it is under way. */
  busy?: boolean
}

const ROLE = { default: 'Default', quick: 'Quick' }

/**
 * One of the user's AI models, on one line: its name over what its provider knows it as, what it
 * is used for, whether it only decides, whether the deployment provides it, and for one the user
 * added, a menu to change it or add another like it, and the way to remove it.
 */
export const ModelListItem = ({ name, id, builtIn = false, decides = false, roles = [], onEdit, onDuplicate, onRemove, busy = false }: ModelListItemProps) => (
  <li className="flex items-center gap-3 border-t border-kumo-line py-3 first:border-t-0">
    <span className="flex min-w-0 flex-1 flex-col leading-snug">
      <span className="truncate font-medium text-kumo-default">{name}</span>
      {id !== name && <span className="truncate text-sm text-kumo-subtle">{id}</span>}
    </span>
    {roles.map((role) => <Badge key={role} variant="info">{ROLE[role]}</Badge>)}
    {decides && <Tag>Decides</Tag>}
    {builtIn && <Tag>Built-in</Tag>}
    {(onEdit || onDuplicate) && (
      <DropdownMenu icon={MoreHorizontalIcon} aria-label={`More for ${name}`} triggerVariant="ghost" triggerClassName={LIST_ACTION} align="end">
        {onEdit && <DropdownMenu.Item icon={PenIcon} onSelect={onEdit} disabled={busy}>Edit…</DropdownMenu.Item>}
        {onDuplicate && <DropdownMenu.Item icon={Copy01Icon} onSelect={onDuplicate} disabled={busy}>Duplicate…</DropdownMenu.Item>}
      </DropdownMenu>
    )}
    {onRemove && (
      <ConfirmMenu
        icon={Delete02Icon}
        aria-label={`Remove ${name}`}
        triggerVariant="ghost"
        triggerClassName={LIST_ACTION}
        title={`Remove ${name}?`}
        description={decides ? 'It can no longer be given to a gadget.' : 'It can no longer be chosen for chats. Messages it wrote stay where they are.'}
        confirmLabel="Remove"
        onConfirm={onRemove}
        disabled={busy}
      />
    )}
  </li>
)
