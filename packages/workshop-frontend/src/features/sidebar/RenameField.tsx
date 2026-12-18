import { useState } from 'react'
import { isImeComposing } from '../../keyboardEvent'

/**
 * The inline title editor a row shows while renaming. Enter or leaving the field saves, Escape
 * cancels; an empty or unchanged title saves nothing.
 */
const RenameField = ({ initialTitle, label, onCommit, onDone }: {
  initialTitle: string
  label: string
  onCommit: (title: string) => void
  onDone: () => void
}) => {
  const [value, setValue] = useState(initialTitle)
  const commit = () => {
    const title = value.trim()
    if (title && title !== initialTitle) onCommit(title)
    onDone()
  }
  return (
    <input
      // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened from the row's menu to type a name at once.
      autoFocus
      aria-label={label}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={commit}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') onDone()
      }}
      className="relative z-[2] h-5 min-w-0 flex-1 rounded-sm bg-kumo-base px-1 -mx-1 text-[13px] text-kumo-strong outline-none ring-1 ring-kumo-ring"
    />
  )
}

export default RenameField
