import { DropdownMenu } from '@cloudflare/kumo'
import { Blueprint, DotsThree, PencilSimple, Trash } from '@phosphor-icons/react'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from '../../components/menuStyles'
import TitleBarButton from './TitleBarButton'

/**
 * The `⋯` menu of the gadget the pane shows: rename, publish it as a blueprint, take an update from
 * its blueprint, delete. A dot marks it while its blueprint has a newer release.
 */
const GadgetMenu = ({ draft, blueprintUpdate, onRename, onPublish, onDelete }: {
  /** Still pending in a chat: nothing to publish yet. */
  draft: boolean
  /** Absent for a gadget built from scratch, which follows no blueprint. */
  blueprintUpdate: { available: boolean; allowed: boolean; onOpen: () => void } | undefined
  onRename: () => void
  onPublish: () => void
  onDelete: () => void
}) => (
  <DropdownMenu>
    <DropdownMenu.Trigger
      render={(
        <TitleBarButton label={blueprintUpdate?.available ? 'Gadget actions (blueprint update available)' : 'Gadget actions'} className="relative">
          <DotsThree size={16} weight="bold" />
          {blueprintUpdate?.available && (
            <span aria-hidden="true" className="absolute top-1 right-1 size-1.5 rounded-full bg-kumo-brand" />
          )}
        </TitleBarButton>
      )}
    />
    <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
      <DropdownMenu.Item className={MENU_ITEM} onClick={onRename}>
        <PencilSimple size={14} /> Rename
      </DropdownMenu.Item>
      <DropdownMenu.Item className={MENU_ITEM} disabled={draft} onClick={onPublish}>
        <Blueprint size={14} /> Publish as blueprint…
      </DropdownMenu.Item>
      {blueprintUpdate && (
        <DropdownMenu.Item className={MENU_ITEM} disabled={!blueprintUpdate.allowed} onClick={blueprintUpdate.onOpen}>
          <span className="min-w-0 flex-1">Update from blueprint…</span>
          {blueprintUpdate.available && (
            <span className="ml-3 shrink-0 text-[11px] leading-4 font-medium text-kumo-brand">Update available</span>
          )}
        </DropdownMenu.Item>
      )}
      <DropdownMenu.Separator />
      <DropdownMenu.Item variant="danger" className={MENU_ITEM_DANGER} onClick={onDelete}>
        <Trash size={14} /> Delete…
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu>
)

export default GadgetMenu
