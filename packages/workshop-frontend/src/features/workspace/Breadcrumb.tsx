import { Fragment } from 'react'
import { CaretRight } from '@phosphor-icons/react'
import EditableTitle from './EditableTitle'

/** One part of the title bar's breadcrumb. */
export type Crumb = {
  key: string
  title: string
  /** What the part names ("project", "chat"), for accessible names. */
  label: string
  /** Renames it in place; or, for a part that is a way back, `onOpen` goes there. */
  action: { kind: 'rename'; onRename: (title: string) => void } | { kind: 'open'; onOpen: () => void } | { kind: 'none' }
}

/**
 * `Project ▸ Chat`, the last part stronger than the ones before it. The part being renamed is
 * controlled by its key, so a menu's Rename can open its field.
 */
const Breadcrumb = ({ crumbs, editing, onEditingChange }: {
  crumbs: readonly Crumb[]
  editing: string | null
  onEditingChange: (key: string | null) => void
}) => (
  <>
    {crumbs.map((crumb, index) => {
      const strong = index === crumbs.length - 1
      const { action } = crumb
      return (
        <Fragment key={crumb.key}>
          {index > 0 && <CaretRight aria-hidden="true" size={10} className="shrink-0 text-kumo-inactive" />}
          {action.kind === 'rename' ? (
            <EditableTitle
              title={crumb.title}
              label={crumb.label}
              strong={strong}
              editing={editing === crumb.key}
              onEditingChange={next => onEditingChange(next ? crumb.key : null)}
              onRename={action.onRename}
            />
          ) : action.kind === 'open' ? (
            <button
              type="button"
              onClick={action.onOpen}
              title={`Back to ${crumb.title}`}
              className="h-6 min-w-0 cursor-pointer truncate rounded-sm px-1.5 text-[13px] text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
            >
              {crumb.title}
            </button>
          ) : (
            <span className={`min-w-0 truncate px-1.5 text-[13px] ${strong ? 'font-medium text-kumo-strong' : 'text-kumo-subtle'}`}>
              {crumb.title}
            </span>
          )}
        </Fragment>
      )
    })}
  </>
)

export default Breadcrumb
