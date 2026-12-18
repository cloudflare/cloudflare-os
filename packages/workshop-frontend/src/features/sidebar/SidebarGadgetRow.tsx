import { Link } from '@tanstack/react-router'
import { FormatGlyph } from '../../components/format/FormatVisuals'
import type { SidebarGadget } from './sidebarModel'
import SidebarRow from './SidebarRow'
import StatusMark from './StatusMark'

/** A kept gadget of a project. It opens the gadget on mainline, with no chat. */
const SidebarGadgetRow = ({ gadget, selected }: { gadget: SidebarGadget; selected: boolean }) => {
  const waiting = gadget.waitingActions
  return (
    <SidebarRow
      depth={1}
      selected={selected}
      leading={<FormatGlyph output={gadget.output} size="sm" />}
      title={gadget.title || 'Untitled gadget'}
      trailing={waiting > 0
        ? <span aria-label={`${waiting} ${waiting === 1 ? 'action' : 'actions'} waiting`}>{waiting}</span>
        : undefined}
      status={waiting > 0 && <StatusMark status="waiting" />}
      renderMain={(props) => (
        <Link
          {...props}
          to="/workspace/$id"
          params={{ id: gadget.workspaceId }}
          search={{ w: gadget.gadgetId }}
          aria-current={selected ? 'page' : undefined}
        />
      )}
    />
  )
}

export default SidebarGadgetRow
