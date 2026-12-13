import { DropdownMenu } from '@gadgets/ui'
import { LayoutThreeColumnIcon } from './icons'

export type ColumnPickerProps = {
  /** The columns that can be shown or not, in the list's order; one always shown is left out. */
  columns: { id: string; label: string }[]
  /** Which are shown. */
  shown: ReadonlySet<string>
  onShownChange: (id: string, shown: boolean) => void
  /** Puts every column back as it is by default; none while they are. */
  onReset?: () => void
}

/**
 * The menu a table's columns are chosen in, by the table's other controls: each column, ticked
 * while it shows, and staying open so that several can be set; then a way back to the defaults.
 */
export const ColumnPicker = ({ columns, shown, onShownChange, onReset }: ColumnPickerProps) => (
  // Below its button, as other menus open, rather than over it, and as tall as the window lets it
  // be, so that Reset is in reach; it scrolls only where even that is short.
  // Its button stays as it is while it is open, and the last item clears the menu's edge as it scrolls.
  <DropdownMenu icon={LayoutThreeColumnIcon} aria-label="Columns" side="bottom" align="end" keepTrigger popupClassName="max-h-(--available-height) [&_.dropdown-menu-items]:pb-2.5">
    <DropdownMenu.Label>Show columns</DropdownMenu.Label>
    {columns.map(({ id, label }) => (
      <DropdownMenu.CheckboxItem key={id} checked={shown.has(id)} onCheckedChange={(on) => onShownChange(id, on)}>{label}</DropdownMenu.CheckboxItem>
    ))}
    <DropdownMenu.Separator />
    {/* Always there, so that the menu keeps its size as columns are set. */}
    <DropdownMenu.Item disabled={!onReset} onSelect={() => onReset?.()}>
      <span className={onReset ? undefined : 'text-kumo-inactive'}>Reset to default</span>
    </DropdownMenu.Item>
  </DropdownMenu>
)
