import { Fragment, type ReactNode } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import { CaretDown, CaretRight } from '@phosphor-icons/react'
import { MENU_CONTENT, MENU_ITEM, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import EditableTitle from './EditableTitle'

/** One choice of a part that switches between its siblings: another gadget, say. */
export type CrumbOption = { key: string; title: string; icon?: ReactNode }

/** One part of the title bar's breadcrumb. */
export type Crumb = {
  key: string
  title: string
  /** What the part names ("project", "chat"), for accessible names. */
  label: string
  /**
   * Renames it in place; or, for a part that is a way back, `onOpen` goes there; or, for a part
   * with siblings to switch to, picks one of `options` (the part's own key among them).
   */
  action:
    | { kind: 'rename'; onRename: (title: string) => void }
    | { kind: 'open'; onOpen: () => void }
    | { kind: 'pick'; options: readonly CrumbOption[]; onPick: (key: string) => void }
    | { kind: 'none' }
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
          ) : action.kind === 'pick' ? (
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={(
                  <button
                    type="button"
                    aria-label={`${crumb.title}: switch ${crumb.label}`}
                    className={`flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-sm px-1.5 text-[13px] transition-colors hover:bg-kumo-tint data-[popup-open]:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${strong ? 'font-medium text-kumo-strong' : 'text-kumo-subtle'}`}
                  >
                    <span className="min-w-0 truncate">{crumb.title}</span>
                    <CaretDown size={10} className="shrink-0 text-kumo-inactive" />
                  </button>
                )}
              />
              <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE} align="start">
                <DropdownMenu.RadioGroup value={crumb.key} onValueChange={(key: string) => action.onPick(key)}>
                  {action.options.map(option => (
                    <DropdownMenu.RadioItem key={option.key} value={option.key} className={MENU_ITEM} closeOnClick>
                      {option.icon}
                      {option.title}
                    </DropdownMenu.RadioItem>
                  ))}
                </DropdownMenu.RadioGroup>
              </DropdownMenu.Content>
            </DropdownMenu>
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
