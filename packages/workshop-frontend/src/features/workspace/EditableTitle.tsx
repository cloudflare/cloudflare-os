import { useState } from 'react'
import { isImeComposing } from '../../keyboardEvent'

type Props = {
  title: string
  /** What is renamed, for the field's and the button's accessible names ("chat", "project"). */
  label: string
  /** The breadcrumb's last part, drawn stronger than the parts before it. */
  strong: boolean
  editing: boolean
  onEditingChange: (editing: boolean) => void
  onRename: (title: string) => void
}

/** The field a title is renamed in. Mounted per edit, so each starts from the title as it is then. */
export const TitleField = ({ title, label, onEditingChange, onRename }: Omit<Props, 'strong' | 'editing'>) => {
  const [value, setValue] = useState(title)
  const commit = () => {
    const next = value.trim()
    if (next && next !== title) onRename(next)
    onEditingChange(false)
  }
  return (
    <input
      // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by a click or Rename to type at once.
      autoFocus
      aria-label={`Rename ${label}`}
      value={value}
      onChange={e => setValue(e.target.value)}
      onFocus={e => e.target.select()}
      onBlur={commit}
      onKeyDown={e => {
        if (isImeComposing(e)) return
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') onEditingChange(false)
      }}
      className="h-6 min-w-[8rem] max-w-[24rem] rounded-sm bg-kumo-base px-1.5 text-[13px] text-kumo-strong outline-none ring-1 ring-kumo-ring"
      style={{ width: `${Math.max(value.length, 8) + 2}ch` }}
    />
  )
}

/**
 * A title in the breadcrumb that turns into a field when clicked, as a harness's session title
 * does. Enter or leaving the field saves, Escape cancels; an empty or unchanged title saves
 * nothing. `editing` is controlled so a menu's Rename can open the field too.
 */
const EditableTitle = ({ strong, editing, ...field }: Props) => editing
  ? <TitleField {...field} />
  : (
    <button
      type="button"
      title={`Rename ${field.label}`}
      onClick={() => field.onEditingChange(true)}
      className={`h-6 min-w-0 cursor-text truncate rounded-sm px-1.5 text-left text-[13px] transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${
        strong ? 'font-medium text-kumo-strong' : 'text-kumo-subtle'
      }`}
    >
      {field.title}
    </button>
  )

export default EditableTitle
