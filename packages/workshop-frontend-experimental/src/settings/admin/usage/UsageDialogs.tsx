import { useCallback, useState, type ReactNode } from 'react'
import { Dialog } from '@gadgets/ui'
import { BlueprintDialog } from './UsageBlueprint'
import { GadgetDialog } from './UsageGadget'
import { GatekeeperDialog } from './UsageGatekeeper'
import { PersonDialog } from './UsagePerson'
import { WorkspaceDialog } from './UsageWorkspace'
import { ShowUsageContext, type UsageItem } from './usageShow'
import { shownAfter, usageItemKey } from './usageStack'

/**
 * The one dialog Insights shows a person, a gadget, a workspace, a gatekeeper or a blueprint in,
 * over whichever view chose it, for the window `days` long, its figures against the window before
 * where `compare`. What a dialog leads to is shown in it in turn, with Back to what it was chosen
 * from; Close, Escape or a press outside puts every one away at once, so that dialogs never stack
 * over each other.
 */
export const UsageDialogs = ({ days, compare, children }: { days: number; compare: boolean; children: ReactNode }) => {
  const [shown, setShown] = useState<UsageItem[]>([])
  const show = useCallback((item: UsageItem) => setShown((before) => shownAfter(before, item)), [])
  const top = shown.at(-1)
  const close = () => setShown([])
  const back = shown.length > 1 ? () => setShown((before) => before.slice(0, -1)) : undefined
  const props = { days, onBack: back, onClose: close }
  const compared = { ...props, compare }
  return (
    <ShowUsageContext value={show}>
      {children}
      <Dialog open={top !== undefined} onOpenChange={(open) => { if (!open) close() }} wide>
        {top?.kind === 'person' && <PersonDialog key={usageItemKey(top)} item={top} {...props} />}
        {top?.kind === 'gadget' && <GadgetDialog key={usageItemKey(top)} item={top} {...props} />}
        {top?.kind === 'workspace' && <WorkspaceDialog key={usageItemKey(top)} item={top} {...compared} />}
        {top?.kind === 'gatekeeper' && <GatekeeperDialog key={usageItemKey(top)} item={top} {...compared} />}
        {top?.kind === 'blueprint' && <BlueprintDialog key={usageItemKey(top)} item={top} {...compared} />}
      </Dialog>
    </ShowUsageContext>
  )
}
