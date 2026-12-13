import { Fragment } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { DropdownMenu } from '@gadgets/ui'
import { ListFilterIcon } from '@/components/icons'

/** One way an Insights list can be narrowed: one of a few alternatives under its name. */
export type UsageFilterChoice = {
  id: string
  label: string
  options: { id: string; label: string }[]
  value: string
  /** The alternative that narrows nothing. */
  default: string
  onChange: (id: string) => void
}

// A dot at the button's edge while the list is narrowed, as the toolbar's own filter button has.
const NARROWED = "relative after:absolute after:top-0 after:right-0 after:size-2.5 after:rounded-full after:bg-kumo-brand after:ring-2 after:ring-kumo-base after:content-['']"

/**
 * The menu an Insights list is narrowed in, beside its columns: each choice under its own name, then
 * Clear all, the menu as tall as the window lets it be so that Clear all is never under its edge.
 */
export const UsageFilterMenu = ({ choices }: { choices: UsageFilterChoice[] }) => {
  const on = choices.filter((choice) => choice.value !== choice.default).length
  return (
    <DropdownMenu
      icon={ListFilterIcon}
      aria-label={on > 0 ? `Filter (${on} on)` : 'Filter'}
      triggerClassName={cn(on > 0 && NARROWED)}
      side="bottom"
      align="end"
      keepTrigger
      popupClassName="max-h-(--available-height) [&_.dropdown-menu-items]:pb-2.5"
    >
      {choices.map((choice, index) => (
        <Fragment key={choice.id}>
          {index > 0 && <DropdownMenu.Separator />}
          <DropdownMenu.Label>{choice.label}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={choice.value} onValueChange={choice.onChange} aria-label={choice.label}>
            {choice.options.map(({ id, label }) => <DropdownMenu.RadioItem key={id} value={id}>{label}</DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
        </Fragment>
      ))}
      <DropdownMenu.Separator />
      {/* Always there, so that the menu keeps its size as filters are set. */}
      <DropdownMenu.Item disabled={on === 0} onSelect={() => choices.forEach((choice) => choice.value !== choice.default && choice.onChange(choice.default))}>
        <span className={on === 0 ? 'text-kumo-inactive' : undefined}>Clear all</span>
      </DropdownMenu.Item>
    </DropdownMenu>
  )
}
